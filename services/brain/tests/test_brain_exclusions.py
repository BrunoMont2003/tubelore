"""A video the owner excluded from a workspace never reaches answers or Deep mode there."""

import pytest
from conftest import uid
from test_brain_deep import FakeToolLLM, call, deep_body, post, turn, video
from tubelore_brain.llm import ToolTurn
from tubelore_brain.retrieval import hybrid_search
from tubelore_core.db import make_pool

HIDDEN_TEXT = "las bicicletas rojas del museo"
SHOWN_TEXT = "la tortuga azul del acuario"


@pytest.fixture
def pool(db_url):
    p = make_pool(db_url, min_size=1, max_size=2)
    yield p
    p.close()


@pytest.fixture
def shared_workspaces(seed, conn):
    """Two workspaces sharing both videos; `hidden` is excluded from the first one only."""
    hidden = video("Oculto", [HIDDEN_TEXT], yt="h" + uid())
    shown = video("Visible", [SHOWN_TEXT], yt="v" + uid())
    ws_a = seed([hidden, shown])
    ws_b = seed([])
    b_source = conn.execute("select id from sources where workspace_id = %s", (ws_b,)).fetchone()[0]
    for spec in (hidden, shown):
        vid = conn.execute(
            "select id from videos where youtube_id = %s", (spec["youtube_id"],)
        ).fetchone()[0]
        conn.execute("insert into source_videos values (%s, %s)", (b_source, vid))
    hidden_id = conn.execute(
        "select id from videos where youtube_id = %s", (hidden["youtube_id"],)
    ).fetchone()[0]
    conn.execute("insert into workspace_excluded_videos values (%s, %s)", (ws_a, hidden_id))
    return ws_a, ws_b, hidden, shown


async def run_tools(pool, embedder, ws, *calls):
    llm = FakeToolLLM([turn(*calls), ToolTurn(text="", tool_calls=[], usage=None)])
    await post(pool, embedder, llm, deep_body(ws))
    return [m["content"] for m in llm.tool_calls[1][1] if m["role"] == "tool"]


def test_hybrid_search_skips_excluded_video_only_in_that_workspace(
    conn, embedder, shared_workspaces
):
    ws_a, ws_b, hidden, shown = shared_workspaces
    in_a = {h.video_youtube_id for h in hybrid_search(conn, embedder, ws_a, HIDDEN_TEXT)}
    assert in_a == {shown["youtube_id"]}
    in_b = {h.video_youtube_id for h in hybrid_search(conn, embedder, ws_b, HIDDEN_TEXT)}
    assert in_b == {hidden["youtube_id"], shown["youtube_id"]}


async def test_deep_search_skips_excluded_video(pool, embedder, shared_workspaces):
    ws_a, ws_b, hidden, _ = shared_workspaces
    (from_a,) = await run_tools(pool, embedder, ws_a, call("search", query=HIDDEN_TEXT))
    assert "Oculto" not in from_a and hidden["youtube_id"] not in from_a
    (from_b,) = await run_tools(pool, embedder, ws_b, call("search", query=HIDDEN_TEXT))
    assert "Oculto" in from_b


async def test_deep_list_videos_skips_excluded_video(pool, embedder, shared_workspaces):
    ws_a, ws_b, hidden, shown = shared_workspaces
    (from_a,) = await run_tools(pool, embedder, ws_a, call("list_videos"))
    assert hidden["youtube_id"] not in from_a and shown["youtube_id"] in from_a
    (from_b,) = await run_tools(pool, embedder, ws_b, call("list_videos"))
    assert hidden["youtube_id"] in from_b and shown["youtube_id"] in from_b


async def test_deep_read_video_of_excluded_video_is_not_found(pool, embedder, shared_workspaces):
    ws_a, ws_b, hidden, _ = shared_workspaces
    (from_a,) = await run_tools(
        pool, embedder, ws_a, call("read_video", youtube_id=hidden["youtube_id"])
    )
    assert "not found" in from_a.lower() and HIDDEN_TEXT not in from_a
    (from_b,) = await run_tools(
        pool, embedder, ws_b, call("read_video", youtube_id=hidden["youtube_id"])
    )
    assert HIDDEN_TEXT in from_b


def test_workspace_without_exclusions_still_returns_every_video(conn, embedder, seed):
    one = video("Uno", [HIDDEN_TEXT], yt="u" + uid())
    ws = seed([one])
    hits = hybrid_search(conn, embedder, ws, HIDDEN_TEXT)
    assert [h.video_youtube_id for h in hits] == [one["youtube_id"]]
