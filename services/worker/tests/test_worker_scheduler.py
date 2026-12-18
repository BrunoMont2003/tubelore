from datetime import UTC, datetime, timedelta

import pytest
from fakes import FakeLister, make_deps
from tubelore_core import queue
from tubelore_worker import cli, runner
from tubelore_worker.pipeline import SYNC_SOURCE, add_source, create_workspace, sync_source
from tubelore_worker.youtube import ListedVideo, Listing, SourceRef
from typer.testing import CliRunner

NOW = datetime(2026, 12, 18, 12, 0, tzinfo=UTC)


def source(conn, ref="@a", kind="channel", synced=None, enabled=True):
    ws = conn.execute("select id from workspaces limit 1").fetchone()
    ws_id = ws[0] if ws else create_workspace(conn, "w")
    return conn.execute(
        "insert into sources (workspace_id, kind, youtube_ref, last_synced_at, sync_enabled) "
        "values (%s, %s, %s, %s, %s) returning id",
        (ws_id, kind, ref, synced, enabled),
    ).fetchone()[0]


def sync_jobs(conn, states=("queued", "running")):
    return [
        r[0]
        for r in conn.execute(
            "select payload ->> 'source_id' from jobs where kind = %s and state = any(%s) "
            "order by id",
            (SYNC_SOURCE, list(states)),
        )
    ]


def test_enqueues_never_synced_and_stale_sources_only(conn):
    never = source(conn, "@never")
    stale = source(conn, "@stale", synced=NOW - timedelta(hours=24))
    fresh = source(conn, "@fresh", synced=NOW - timedelta(hours=23, minutes=59))
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 2
    assert sorted(sync_jobs(conn)) == sorted([str(never), str(stale)])
    assert str(fresh) not in sync_jobs(conn)


def test_interval_is_configurable(conn):
    src = source(conn, synced=NOW - timedelta(hours=7))
    assert runner.enqueue_due_syncs(conn, NOW, 8) == 0
    assert runner.enqueue_due_syncs(conn, NOW, 6) == 1
    assert sync_jobs(conn) == [str(src)]


def test_disabled_sources_are_skipped(conn):
    source(conn, "@off", enabled=False)
    source(conn, "@off-stale", synced=NOW - timedelta(days=9), enabled=False)
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 0
    assert sync_jobs(conn) == []


def test_video_sources_sync_once_then_never_again(conn):
    unsynced = source(conn, "vid00000001", kind="video")
    source(conn, "vid00000002", kind="video", synced=NOW - timedelta(days=90))
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 1
    assert sync_jobs(conn) == [str(unsynced)]


def test_playlists_are_resynced_like_channels(conn):
    src = source(conn, "PLabc", kind="playlist", synced=NOW - timedelta(days=2))
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 1
    assert sync_jobs(conn) == [str(src)]


@pytest.mark.parametrize("state", ["queued", "running"])
def test_dedupes_against_open_sync_job(conn, state):
    src = source(conn)
    jid = queue.enqueue(conn, SYNC_SOURCE, {"source_id": str(src)})
    conn.execute("update jobs set state = %s where id = %s", (state, jid))
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 0
    assert len(sync_jobs(conn, ("queued", "running", "done", "failed"))) == 1


def test_done_or_failed_job_does_not_block_a_new_one(conn):
    src = source(conn)
    jid = queue.enqueue(conn, SYNC_SOURCE, {"source_id": str(src)})
    conn.execute("update jobs set state = 'failed' where id = %s", (jid,))
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 1


def test_listing_failure_keeps_source_due_and_unsynced(conn):
    class Boom:
        def list_videos(self, ref):
            raise RuntimeError("youtube down")

    ws = create_workspace(conn, "w")
    old = NOW - timedelta(days=3)
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    conn.execute("update sources set last_synced_at = %s where id = %s", (old, sid))
    conn.execute("update jobs set state = 'done'")
    with pytest.raises(RuntimeError):
        sync_source(conn, make_deps(lister=Boom()), sid)
    assert conn.execute("select last_synced_at from sources").fetchone()[0] == old
    assert runner.enqueue_due_syncs(conn, NOW, 24) == 1


def test_successful_sync_makes_source_not_due_again(conn):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    conn.execute("update jobs set state = 'done'")
    lister = FakeLister(Listing("UCx", "X", [ListedVideo("aaaaaaaaaaa", "A", 600)]))
    sync_source(conn, make_deps(lister=lister), sid)
    assert runner.enqueue_due_syncs(conn, datetime.now(UTC), 24) == 0


def test_sync_logs_one_line_with_source_new_and_skipped(conn, caplog):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    lister = FakeLister(Listing("UCx", "X", [ListedVideo("aaaaaaaaaaa", "A", 600)]))
    with caplog.at_level("INFO", logger="tubelore_worker.pipeline"):
        sync_source(conn, make_deps(lister=lister), sid)
    lines = [r.getMessage() for r in caplog.records if "sync" in r.getMessage()]
    assert lines == [f"synced source {sid}: 1 new videos, 0 skipped"]


class StopLoop(Exception):
    pass


def test_run_loop_does_not_check_before_interval_elapsed(conn):
    clock = {"t": 0.0}
    source(conn, "@a")
    calls = []
    real = runner.enqueue_due_syncs

    def spy(c, now, hours):
        calls.append(clock["t"])
        return real(c, now, hours)

    runner.enqueue_due_syncs = spy
    try:

        def sleep(s):
            clock["t"] += s
            if clock["t"] >= 1300:
                raise StopLoop

        deps = make_deps()
        deps.sleep = sleep
        with pytest.raises(StopLoop):
            runner.run_jobs(
                conn,
                deps,
                kinds=[SYNC_SOURCE],
                poll_s=100,
                sync_check_s=600,
                sync_interval_h=24,
                clock=lambda: clock["t"],
            )
    finally:
        runner.enqueue_due_syncs = real
    assert calls == [0.0, 600.0, 1200.0]  # on start, then once per sync_check_s


def test_run_loop_without_scheduler_enqueues_nothing(conn):
    source(conn, "@a")
    assert runner.run_jobs(conn, make_deps(), once=True, kinds=[SYNC_SOURCE, "ingest_video"]) == 0
    assert sync_jobs(conn) == []


def test_cli_run_once_does_not_enqueue_due_syncs(conn, db_url, monkeypatch):
    from fakes import FakeFetcher

    deps = make_deps(lister=FakeLister(Listing("UCx", "X", [])), fetcher=FakeFetcher())
    monkeypatch.setattr(cli, "build_deps", lambda: deps)
    src = source(conn, "@a")
    res = CliRunner().invoke(
        cli.app, ["--database-url", db_url, "run", "--once", "--kinds", SYNC_SOURCE]
    )
    assert res.exit_code == 0, res.output
    assert "processed 0 jobs" in res.stdout
    assert sync_jobs(conn, ("queued", "running", "done", "failed")) == []
    assert conn.execute(
        "select last_synced_at is null from sources where id = %s", (src,)
    ).fetchone() == (True,)


def test_cli_run_once_still_processes_what_is_queued(conn, db_url, monkeypatch):
    from fakes import FakeFetcher

    lister = FakeLister(Listing("UCx", "X", [ListedVideo("aaaaaaaaaaa", "A", 600)]))
    monkeypatch.setattr(cli, "build_deps", lambda: make_deps(lister=lister, fetcher=FakeFetcher()))
    ws = create_workspace(conn, "w")
    src = add_source(conn, ws, SourceRef("channel", "@x"))
    res = CliRunner().invoke(
        cli.app, ["--database-url", db_url, "run", "--once", "--kinds", SYNC_SOURCE]
    )
    assert res.exit_code == 0, res.output
    assert "processed 1 jobs" in res.stdout
    assert conn.execute(
        "select last_synced_at is not null from sources where id = %s", (src,)
    ).fetchone() == (True,)


def test_cli_plain_run_schedules_syncs_with_the_configured_cadence(conn, db_url, monkeypatch):
    seen = {}

    def fake_run_jobs(conn_, deps, **kwargs):
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(cli, "build_deps", lambda: make_deps())
    monkeypatch.setattr(runner, "run_jobs", fake_run_jobs)
    monkeypatch.setenv("SYNC_CHECK_SECONDS", "123")
    monkeypatch.setenv("SYNC_INTERVAL_HOURS", "5")
    res = CliRunner().invoke(cli.app, ["--database-url", db_url, "run"])
    assert res.exit_code == 0, res.output
    assert (seen["once"], seen["sync_check_s"], seen["sync_interval_h"]) == (False, 123, 5)


def test_sync_never_requeues_failed_videos(conn):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    lister = FakeLister(Listing("UCx", "X", [ListedVideo("aaaaaaaaaaa", "A", 600)]))
    sync_source(conn, make_deps(lister=lister), sid)
    conn.execute("update jobs set state = 'failed' where kind = 'ingest_video'")
    conn.execute("update videos set state = 'failed'")
    assert sync_source(conn, make_deps(lister=lister), sid) == 0
    open_jobs = conn.execute(
        "select count(*) from jobs where kind = 'ingest_video' and state in ('queued','running')"
    ).fetchone()[0]
    assert open_jobs == 0


def test_sync_still_enqueues_pending_video_without_open_job_once(conn):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    lister = FakeLister(Listing("UCx", "X", [ListedVideo("aaaaaaaaaaa", "A", 600)]))
    sync_source(conn, make_deps(lister=lister), sid)
    conn.execute("update jobs set state = 'done' where kind = 'ingest_video'")
    assert sync_source(conn, make_deps(lister=lister), sid) == 1
    assert sync_source(conn, make_deps(lister=lister), sid) == 0  # deduped while open


def test_retry_command_requeues_videos_that_sync_skipped(conn, db_url):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    lister = FakeLister(Listing("UCx", "X", [ListedVideo("aaaaaaaaaaa", "A", 600)]))
    sync_source(conn, make_deps(lister=lister), sid)
    conn.execute("update jobs set state = 'failed' where kind = 'ingest_video'")
    conn.execute("update videos set state = 'failed'")
    sync_source(conn, make_deps(lister=lister), sid)
    res = CliRunner().invoke(cli.app, ["--database-url", db_url, "retry", str(ws)])
    assert (res.exit_code, res.stdout) == (0, "requeued 1 jobs\n")
    assert conn.execute("select state from videos").fetchone() == ("pending",)


@pytest.mark.parametrize(
    "name,value",
    [
        ("SYNC_INTERVAL_HOURS", "0"),
        ("SYNC_INTERVAL_HOURS", "abc"),
        ("SYNC_CHECK_SECONDS", "0"),
        ("SYNC_CHECK_SECONDS", "-5"),
    ],
)
def test_cli_run_rejects_invalid_sync_env(conn, db_url, monkeypatch, name, value):
    monkeypatch.setattr(cli, "build_deps", lambda: make_deps())
    monkeypatch.setenv(name, value)
    res = CliRunner().invoke(cli.app, ["--database-url", db_url, "run", "--once"])
    assert res.exit_code == 1
    assert f"error: {name} must be a positive integer, got {value!r}" in res.stderr
