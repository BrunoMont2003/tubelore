"""Deep mode never reaches another workspace's videos, through the public request interface."""

import pytest
from conftest import uid
from test_brain_deep import FakeToolLLM, call, deep_body, post, turn, video
from tubelore_brain.llm import ToolTurn
from tubelore_core.db import make_pool

INJECTION_ID = "' or 1=1 --"
DROP = "'; drop table chunks; --"
A_ONLY_TEXT = "las bicicletas rojas"
B_ONLY_TEXT = "zorro violeta secreto"
SHARED_TEXT = "tema compartido de ambos"


@pytest.fixture
def pool(db_url):
    p = make_pool(db_url, min_size=1, max_size=2)
    yield p
    p.close()


@pytest.fixture
def two_workspaces(seed, conn):
    a_only = video("Solo A", [A_ONLY_TEXT], yt="a" + uid())
    b_only = video("Solo B", [B_ONLY_TEXT], yt="b" + uid())
    shared = video("Compartido", [SHARED_TEXT], yt="s" + uid())
    ws_a = seed([a_only, shared])
    ws_b = seed([b_only])
    b_source = conn.execute("select id from sources where workspace_id = %s", (ws_b,)).fetchone()[0]
    shared_id = conn.execute(
        "select id from videos where youtube_id = %s", (shared["youtube_id"],)
    ).fetchone()[0]
    conn.execute("insert into source_videos values (%s, %s)", (b_source, shared_id))
    return ws_a, ws_b, a_only, b_only, shared


async def run_tools(pool, embedder, ws, *calls):
    """Drive the given tool calls in one deep request; return each tool result in order."""
    llm = FakeToolLLM([turn(*calls), ToolTurn(text="", tool_calls=[], usage=None)])
    await post(pool, embedder, llm, deep_body(ws))
    snapshot = llm.tool_calls[1][1]
    return [m["content"] for m in snapshot if m["role"] == "tool"]


async def test_list_videos_shows_own_and_shared_only(pool, embedder, two_workspaces):
    ws_a, ws_b, a_only, b_only, shared = two_workspaces
    (from_a,) = await run_tools(pool, embedder, ws_a, call("list_videos"))
    assert a_only["youtube_id"] in from_a and shared["youtube_id"] in from_a
    assert b_only["youtube_id"] not in from_a
    (from_b,) = await run_tools(pool, embedder, ws_b, call("list_videos"))
    assert b_only["youtube_id"] in from_b and shared["youtube_id"] in from_b
    assert a_only["youtube_id"] not in from_b and "Solo A" not in from_b


@pytest.mark.parametrize(
    "args",
    [{}, {"start_s": -1}, {"start_s": 0}],
)
async def test_read_video_of_another_workspace_is_not_found(pool, embedder, two_workspaces, args):
    ws_a, _, _, b_only, _ = two_workspaces
    (result,) = await run_tools(
        pool, embedder, ws_a, call("read_video", youtube_id=b_only["youtube_id"], **args)
    )
    assert "not found" in result.lower()
    assert B_ONLY_TEXT not in result and "Solo B" not in result


async def test_read_video_injection_id_is_not_found(pool, embedder, two_workspaces):
    ws_a, _, _, _, _ = two_workspaces
    (result,) = await run_tools(
        pool, embedder, ws_a, call("read_video", youtube_id=INJECTION_ID, start_s=-1)
    )
    assert "not found" in result.lower()
    assert A_ONLY_TEXT not in result and SHARED_TEXT not in result


async def test_read_video_shared_is_readable_from_both(pool, embedder, two_workspaces):
    ws_a, ws_b, _, _, shared = two_workspaces
    for ws in (ws_a, ws_b):
        (result,) = await run_tools(
            pool, embedder, ws, call("read_video", youtube_id=shared["youtube_id"])
        )
        assert SHARED_TEXT in result


async def test_search_never_returns_another_workspaces_text(pool, embedder, two_workspaces):
    ws_a, ws_b, _, _, _ = two_workspaces
    (result,) = await run_tools(pool, embedder, ws_a, call("search", query=B_ONLY_TEXT))
    assert "zorro" not in result and "Solo B" not in result
    (result,) = await run_tools(pool, embedder, ws_b, call("search", query=A_ONLY_TEXT))
    assert "bicicletas" not in result and "Solo A" not in result


async def test_sql_injection_in_search_leaves_chunks_intact(pool, embedder, conn, two_workspaces):
    ws_a, _, _, _, _ = two_workspaces
    before = conn.execute("select count(*) from chunks").fetchone()[0]
    (result,) = await run_tools(pool, embedder, ws_a, call("search", query=DROP))
    assert "Solo B" not in result and "zorro" not in result
    assert conn.execute("select count(*) from chunks").fetchone()[0] == before
    assert conn.execute("select to_regclass('chunks')").fetchone()[0] is not None
