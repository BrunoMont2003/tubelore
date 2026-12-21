"""Deep mode: a hand-written tool loop that gathers chunks before the normal cited answer.

The model gets three tools over the request's workspace (`search`, `list_videos`, `read_video`)
through LiteLLM tool calling, for at most `DEEP_MAX_STEPS` non-streaming calls. Every chunk a tool
returns joins one cumulative list (deduplicated by id, global 1-based numbers, capped at
`MAX_CHUNKS`); the final answer is the regular `stream_answer` over that list, so citation
verification is unchanged. The model's own text during the loop is never shown to the user.

Reduced mode (no paid route available): at most `REDUCED_STEPS` calls, tool results show each
passage as its first `REDUCED_WORDS` words and at most `REDUCED_CHUNKS` passages are gathered,
so the whole answer fits the free model's tokens-per-minute.
"""

import asyncio
import json
import logging
import math
from collections.abc import AsyncIterator
from typing import Any

from psycopg.rows import dict_row
from tubelore_core.embeddings import Embedder

from tubelore_brain.llm import ToolCall
from tubelore_brain.retrieval import _COLUMNS, _SCOPE, RetrievedChunk, format_date, hybrid_search

log = logging.getLogger("tubelore_brain")

KNOWN_TOOLS = ("search", "list_videos", "read_video")
DEEP_MAX_STEPS = 4
MAX_CHUNKS = 24
STEP_MAX_TOKENS = 300
SEARCH_K = 8
LIST_LIMIT = 40
READ_LIMIT = 8
REDUCED_STEPS = 2
REDUCED_WORDS = 60
REDUCED_CHUNKS = 8

DEEP_SYSTEM_PROMPT = """\
You research a workspace of YouTube videos to answer the user's latest question. Gather evidence \
with the tools: search(query) finds relevant passages, list_videos(order) shows which videos exist \
(newest or oldest first, at most 40), read_video(youtube_id, start_s) reads a video's passages in \
order. Make several searches for questions that compare videos or periods. Tool results number \
each passage as [n]. When you have enough evidence, or the videos do not cover the question, reply \
without calling a tool; your final answer is written in a separate step.
"""

TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "search",
            "description": "Search the workspace's videos; returns the best matching passages.",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_videos",
            "description": (
                "List up to 40 of the workspace's indexed videos with their publication dates, "
                "newest or oldest first; call it with order newest and order oldest to compare "
                "periods."
            ),
            "parameters": {
                "type": "object",
                "properties": {"order": {"type": "string", "enum": ["newest", "oldest"]}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_video",
            "description": "Read one video's passages in order, starting at start_s seconds.",
            "parameters": {
                "type": "object",
                "properties": {
                    "youtube_id": {"type": "string"},
                    "start_s": {"type": "number"},
                },
                "required": ["youtube_id"],
            },
        },
    },
]

# Same workspace scope as retrieval, keyed on the video row instead of the chunk row.
_VIDEO_SCOPE = _SCOPE.replace("c.video_id", "v.id")

_LIST_SQL = {
    direction: f"""
select v.youtube_id, v.title, v.published_at
from videos v
where v.state = 'indexed' and {_VIDEO_SCOPE}
order by v.published_at {direction} nulls last, v.youtube_id
limit {LIST_LIMIT}
"""
    for direction in ("asc", "desc")
}

_READ_SQL = f"""
select {_COLUMNS}
from chunks c join videos v on v.id = c.video_id
where {_SCOPE} and v.youtube_id = %(youtube_id)s and c.end_s > %(start_s)s
order by c.ord
limit {READ_LIMIT}
"""


def sum_usage(*usages: dict[str, Any] | None) -> dict[str, Any] | None:
    total: dict[str, Any] = {}
    for usage in usages:
        for key, value in (usage or {}).items():
            total[key] = total.get(key, 0) + value
    return total or None


def _list_order(args: dict[str, Any]) -> str:
    """`oldest` or `newest`; anything else is `newest`."""
    return "oldest" if args.get("order") == "oldest" else "newest"


class DeepGather:
    """Runs the tool loop; `steps()` yields `step` payloads, then `chunks`/`usage` are final."""

    def __init__(
        self,
        *,
        llm,
        model: str,
        pool,
        embedder: Embedder,
        workspace_id: str,
        history: list[dict[str, str]],
        reduced: bool = False,
    ):
        self.llm, self.model, self.pool, self.embedder = llm, model, pool, embedder
        self.workspace_id, self.history = workspace_id, history
        self.max_steps = REDUCED_STEPS if reduced else DEEP_MAX_STEPS
        self.max_chunks = REDUCED_CHUNKS if reduced else MAX_CHUNKS
        self.excerpt_words = REDUCED_WORDS if reduced else None
        self.chunks: list[RetrievedChunk] = []
        self.usage: dict[str, Any] | None = None
        self.fell_back = False

    def _remember(self, found: list[RetrievedChunk]) -> str:
        """Add new chunks (up to the cap) and render every returned one with its global number."""
        numbers = {c.id: n for n, c in enumerate(self.chunks, start=1)}
        lines = []
        for chunk in found:
            if chunk.id not in numbers and len(self.chunks) < self.max_chunks:
                self.chunks.append(chunk)
                numbers[chunk.id] = len(self.chunks)
            if chunk.id in numbers:
                title = chunk.title or chunk.video_youtube_id
                text = chunk.text
                if self.excerpt_words:
                    text = " ".join(text.split()[: self.excerpt_words])
                lines.append(
                    f"[{numbers[chunk.id]}] (video: {title}, {format_date(chunk.published_at)}) "
                    f"{text}"
                )
        return "\n\n".join(lines) or "No new passages found."

    def _run_tool(self, call: ToolCall) -> str:
        args = call.arguments
        with self.pool.connection() as conn:
            if call.name == "search":
                query = args.get("query")
                query = query.strip() if isinstance(query, str) else ""
                if not query:
                    return "search needs a non-empty query."
                found = hybrid_search(conn, self.embedder, self.workspace_id, query, k=SEARCH_K)
                return self._remember(found)
            if call.name == "list_videos":
                params = {"workspace_id": self.workspace_id}
                sql = _LIST_SQL["asc" if _list_order(args) == "oldest" else "desc"]
                with conn.cursor(row_factory=dict_row) as cur:
                    rows = cur.execute(sql, params).fetchall()
                return (
                    "\n".join(
                        f"{r['youtube_id']} | {r['title'] or '(untitled)'} | "
                        f"{format_date(r['published_at'])}"
                        for r in rows
                    )
                    or "No indexed videos."
                )
            if call.name == "read_video":
                try:
                    start_s = float(args.get("start_s") or 0)
                except (TypeError, ValueError, OverflowError):
                    start_s = 0.0
                if not math.isfinite(start_s):
                    start_s = 0.0
                params = {
                    "workspace_id": self.workspace_id,
                    "youtube_id": str(args.get("youtube_id", "")),
                    "start_s": start_s,
                }
                with conn.cursor(row_factory=dict_row) as cur:
                    rows = cur.execute(_READ_SQL, params).fetchall()
                if not rows:
                    return "Video not found in this workspace, or nothing to read from there."
                return self._remember([RetrievedChunk(**r) for r in rows])
        return f"Unknown tool {call.name!r}."

    async def steps(self) -> AsyncIterator[dict[str, Any]]:
        """Yield a `step{tool, input}` payload before each tool runs."""
        if not hasattr(self.llm, "complete_with_tools"):
            self.fell_back = True
            return
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": DEEP_SYSTEM_PROMPT},
            *self.history,
        ]
        for step in range(self.max_steps):
            try:
                turn = await self.llm.complete_with_tools(
                    model=self.model,
                    messages=messages,
                    tools=TOOLS,
                    max_tokens=STEP_MAX_TOKENS,
                )
                self.usage = sum_usage(self.usage, turn.usage)
                if not turn.tool_calls:
                    return
                messages.append(
                    {
                        "role": "assistant",
                        "content": turn.text or None,
                        "tool_calls": [
                            {
                                "id": c.id,
                                "type": "function",
                                "function": {
                                    "name": c.name,
                                    "arguments": json.dumps(c.arguments, ensure_ascii=False),
                                },
                            }
                            for c in turn.tool_calls
                        ],
                    }
                )
                for call in turn.tool_calls:
                    if call.name in KNOWN_TOOLS:
                        shown = (
                            _list_order(call.arguments)
                            if call.name == "list_videos"
                            else call.arguments.get("query") or call.arguments.get("youtube_id")
                        )
                        yield {"tool": call.name, "input": str(shown or "")}
                    result = await asyncio.to_thread(self._run_tool, call)
                    messages.append({"role": "tool", "tool_call_id": call.id, "content": result})
            except Exception as e:
                if step == 0:
                    log.warning("deep mode unavailable, answering normally: %s", type(e).__name__)
                    self.fell_back = True
                else:
                    log.warning(
                        "deep step %d failed, answering with what was found: %s",
                        step + 1,
                        type(e).__name__,
                    )
                return


__all__ = ["DEEP_MAX_STEPS", "REDUCED_CHUNKS", "DeepGather", "sum_usage"]
