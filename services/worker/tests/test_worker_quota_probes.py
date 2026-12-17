"""Per-owner video cap (S8) and quota CLI edge cases."""

import threading

from fakes import FakeLister, make_deps
from tubelore_core.db import connect
from tubelore_worker import cli, pipeline
from tubelore_worker.pipeline import add_source, create_workspace, sync_source
from tubelore_worker.youtube import ListedVideo, Listing, SourceRef
from typer.testing import CliRunner

runner = CliRunner()


def user(conn, email):
    return str(
        conn.execute(
            "insert into users (name, email) values ('U', %s) returning id", (email,)
        ).fetchone()[0]
    )


def src(conn, uid, ref):
    return add_source(conn, create_workspace(conn, "W" + ref, uid), SourceRef("channel", ref))


def listing(*ids):
    return Listing("UCchan", "Chan", [ListedVideo(i, i, 600) for i in ids])


def vid(n):
    return f"vid{n:08d}"


def jobs_for(conn):
    return sorted(
        r[0]
        for r in conn.execute("select payload->>'video_id' from jobs where kind='ingest_video'")
    )


def count_req(conn, uid):
    return conn.execute("select count(*) from videos where requested_by=%s", (uid,)).fetchone()[0]


def skipped(conn, sid):
    return conn.execute("select skipped_videos from sources where id=%s", (sid,)).fetchone()[0]


def test_unlimited_override_ignores_env_default(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "1")
    uid = user(conn, "a@x.com")
    pipeline.set_quota(conn, "a@x.com", None, (pipeline.UNLIMITED,))
    sid = src(conn, uid, "@a")
    assert (
        sync_source(conn, make_deps(lister=FakeLister(listing(*[vid(i) for i in range(5)]))), sid)
        == 5
    )
    assert count_req(conn, uid) == 5 and skipped(conn, sid) == 0


def test_skipped_never_stored_or_enqueued_and_raise_limit_recovers(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "0")
    uid = user(conn, "a@x.com")
    sid = src(conn, uid, "@a")
    deps = make_deps(lister=FakeLister(listing(*[vid(i) for i in range(3)])))
    assert sync_source(conn, deps, sid) == 0
    assert conn.execute("select count(*) from videos").fetchone()[0] == 0
    assert conn.execute("select count(*) from source_videos").fetchone()[0] == 0
    assert jobs_for(conn) == [] and skipped(conn, sid) == 3
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "10")
    assert sync_source(conn, deps, sid) == 3
    assert count_req(conn, uid) == 3 and skipped(conn, sid) == 0


def test_shared_video_free_at_zero_and_keeps_requester(conn):
    a, b = user(conn, "a@x.com"), user(conn, "b@x.com")
    pipeline.set_quota(conn, "b@x.com", None, (0,))
    sa, sb = src(conn, a, "@a"), src(conn, b, "@b")
    sync_source(conn, make_deps(lister=FakeLister(listing(vid(1), vid(2)))), sa)
    sync_source(conn, make_deps(lister=FakeLister(listing(vid(1), vid(2), vid(3)))), sb)
    assert count_req(conn, a) == 2 and count_req(conn, b) == 0
    assert skipped(conn, sb) == 1
    assert (
        conn.execute("select count(*) from source_videos where source_id=%s", (sb,)).fetchone()[0]
        == 2
    )


def test_ownerless_uncapped_even_with_env_zero(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "0")
    sid = add_source(conn, create_workspace(conn, "Legacy"), SourceRef("channel", "@l"))
    assert sync_source(conn, make_deps(lister=FakeLister(listing(vid(1), vid(2)))), sid) == 2
    assert skipped(conn, sid) == 0


def test_two_owners_race_same_new_videos_each_video_counted_once(conn, db_url, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "3")
    a, b = user(conn, "a@x.com"), user(conn, "b@x.com")
    sa, sb = src(conn, a, "@a"), src(conn, b, "@b")
    ids = [vid(i) for i in range(6)]
    errors = []

    def run(sid):
        try:
            with connect(db_url) as c:
                sync_source(c, make_deps(lister=FakeLister(listing(*ids))), sid)
        except Exception as e:  # pragma: no cover
            errors.append(e)

    ts = [threading.Thread(target=run, args=(s,)) for s in (sa, sb)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert errors == []
    assert count_req(conn, a) <= 3 and count_req(conn, b) <= 3
    total = conn.execute("select count(*) from videos").fetchone()[0]
    assert count_req(conn, a) + count_req(conn, b) == total
    assert len(jobs_for(conn)) == total


def test_quota_set_rejects_bad_values_without_writing(conn, db_url):
    user(conn, "a@x.com")
    for args in (
        ["--videos", "-1"],
        ["--messages", "unlimited"],
        ["--videos", "1.5"],
        ["--videos", "2147483648"],
        [],
    ):
        res = runner.invoke(cli.app, ["--database-url", db_url, "quota", "set", "a@x.com", *args])
        assert res.exit_code == 2
    assert conn.execute("select count(*) from user_limits").fetchone()[0] == 0
    runner.invoke(
        cli.app,
        [
            "--database-url",
            db_url,
            "quota",
            "set",
            "a@x.com",
            "--messages",
            "5",
            "--videos",
            "unlimited",
        ],
    )
    keep = runner.invoke(
        cli.app, ["--database-url", db_url, "quota", "set", "a@x.com", "--messages", "default"]
    )
    assert keep.output == "a@x.com\tquestions/day default\tvideos unlimited\n"
