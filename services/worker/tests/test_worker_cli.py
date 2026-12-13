import re

import pytest
from fakes import FakeFetcher, info, make_deps, talk
from tubelore_worker import cli
from typer.testing import CliRunner

runner = CliRunner()
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


@pytest.fixture
def invoke(conn, db_url, monkeypatch):
    deps = make_deps(fetcher=FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()}))
    monkeypatch.setattr(cli, "build_deps", lambda: deps)

    def _invoke(*args):
        return runner.invoke(cli.app, ["--database-url", db_url, *args])

    return _invoke


def test_workspace_create_and_list(invoke):
    created = invoke("workspace", "create", "Main")
    assert created.exit_code == 0
    wid = created.stdout.strip()
    assert re.fullmatch(UUID, wid)
    listed = invoke("workspace", "list")
    assert listed.exit_code == 0
    assert listed.stdout.splitlines() == [f"{wid}\tMain"]


def test_source_add_prints_id_and_kind_and_is_idempotent(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    first = invoke("source", "add", wid, "@Tom.Bidgood")
    assert first.exit_code == 0
    assert re.fullmatch(rf"{UUID}\tchannel", first.stdout.strip())
    assert (
        invoke("source", "add", wid, "https://www.youtube.com/@Tom.Bidgood").stdout == first.stdout
    )
    assert conn.execute("select count(*) from sources").fetchone()[0] == 1
    assert conn.execute("select count(*) from jobs").fetchone()[0] == 1


def test_source_add_rejects_bad_ref_and_unknown_workspace(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    bad = invoke("source", "add", wid, "nonsense ref")
    assert bad.exit_code == 2
    assert "unrecognized" in bad.stderr
    missing = invoke("source", "add", "00000000-0000-0000-0000-000000000000", "@x")
    assert missing.exit_code == 1
    assert "workspace not found" in missing.stderr
    assert conn.execute("select count(*) from sources").fetchone()[0] == 0


def test_run_once_then_status(invoke):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    invoke("source", "add", wid, "vid00000001")
    ran = invoke("run", "--once")
    assert ran.exit_code == 0
    assert "processed 2 jobs" in ran.stdout
    status = invoke("status", wid)
    assert status.exit_code == 0
    lines = status.stdout.splitlines()
    assert "indexed\t1" in lines and "failed\t0" in lines
    assert re.fullmatch(r"chunks\t[1-9]\d*", lines[-1])


def test_run_respects_max_jobs_and_kinds(invoke):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    invoke("source", "add", wid, "vid00000001")
    assert "processed 0 jobs" in invoke("run", "--once", "--kinds", "ingest_video").stdout
    assert "processed 1 jobs" in invoke("run", "--once", "--max-jobs", "1").stdout


def test_status_unknown_workspace(invoke):
    res = invoke("status", "00000000-0000-0000-0000-000000000000")
    assert res.exit_code == 1
    assert "workspace not found" in res.stderr


def test_help_lists_commands():
    res = runner.invoke(cli.app, ["--help"])
    assert res.exit_code == 0
    for word in ("workspace", "source", "run", "status"):
        assert word in res.stdout


def _seed_chunk(conn, text="hola mundo", vector_text="otra cosa"):
    from tubelore_core.embeddings import FakeEmbedder

    vid = conn.execute("insert into videos (youtube_id) values ('vx') returning id").fetchone()[0]
    conn.execute(
        "insert into chunks (video_id, ord, start_s, end_s, text, segments, language, embedding) "
        "values (%s, 0, 0, 1, %s, '[]', 'es', %s)",
        (vid, text, FakeEmbedder(768).embed_documents([vector_text])[0]),
    )


def test_run_refuses_when_index_uses_another_embedding_model(invoke, conn):
    from tubelore_core.embeddings import record_embedding_model

    record_embedding_model(conn, "some/other-model")
    _seed_chunk(conn)
    result = invoke("run", "--once")
    assert result.exit_code == 1
    assert "reindex" in result.stderr
    assert conn.execute("select count(*) from jobs where state = 'running'").fetchone()[0] == 0


def test_reindex_reembeds_every_chunk_and_records_model(invoke, conn):
    from tubelore_core.config import get_settings
    from tubelore_core.embeddings import FakeEmbedder, record_embedding_model

    record_embedding_model(conn, "some/other-model")
    _seed_chunk(conn, text="hola mundo")
    result = invoke("reindex")
    assert result.exit_code == 0
    assert "reindexed 1 chunks" in result.stdout
    stored = conn.execute("select embedding::text from chunks").fetchone()[0]
    expected = FakeEmbedder(768).embed_documents(["hola mundo"])[0]
    got = [float(x) for x in stored.strip("[]").split(",")]
    assert max(abs(a - b) for a, b in zip(got, expected, strict=True)) < 1e-5
    meta = conn.execute("select value from app_meta where key = 'embedding_model'").fetchone()
    assert meta == (get_settings().embedding_model,)
