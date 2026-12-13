import re

import pytest
from fakes import FakeFetcher, FakeLister, info, make_deps, talk
from tubelore_core import queue
from tubelore_worker import cli
from tubelore_worker.pipeline import add_source, create_workspace, ingest_video, retry_failed
from tubelore_worker.runner import MaxCooldownsReached, requeue, run_jobs
from tubelore_worker.youtube import (
    ListedVideo,
    Listing,
    RateLimitedError,
    SourceRef,
    is_rate_limited,
)
from typer.testing import CliRunner

E429 = "ERROR: unable to download video data: HTTP Error 429: Too Many Requests"


class FlakyFetcher(FakeFetcher):
    """Raises `error` from fetch_info or download for the first `times` calls (None = always)."""

    def __init__(self, error, where="info", times=None, **kw):
        super().__init__(**kw)
        self.error, self.where, self.times, self.raised = error, where, times, 0

    def _maybe_raise(self, where):
        if where == self.where and (self.times is None or self.raised < self.times):
            self.raised += 1
            raise self.error

    def fetch_info(self, youtube_id):
        self._maybe_raise("info")
        return super().fetch_info(youtube_id)

    def download(self, track):
        self._maybe_raise("download")
        return super().download(track)


def new_video(conn, yid="vid00000001"):
    return conn.execute(
        "insert into videos (youtube_id) values (%s) returning id", (yid,)
    ).fetchone()[0]


def queue_ingest(conn, yid="vid00000001"):
    vid = new_video(conn, yid)
    queue.enqueue(conn, "ingest_video", {"video_id": str(vid), "youtube_id": yid})
    return vid


def job(conn, jid=None):
    return conn.execute(
        "select state, attempts, last_error from jobs order by id limit 1"
        if jid is None
        else "select state, attempts, last_error from jobs where id = %s",
        () if jid is None else (jid,),
    ).fetchone()


def video(conn, yid="vid00000001"):
    return conn.execute(
        "select state, error, attempts from videos where youtube_id = %s", (yid,)
    ).fetchone()


def ok_fetcher(*yids):
    return FakeFetcher(
        {y: info(youtube_id=y) for y in yids}, {f"http://x/{y}": talk() for y in yids}
    )


# --- classification -------------------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [E429, "HTTP Error 429", "Client Error: Too Many Requests for url", "too many requests"],
)
def test_is_rate_limited_detects_429_text(text):
    assert is_rate_limited(RuntimeError(text))
    assert is_rate_limited(RateLimitedError("x"))


@pytest.mark.parametrize("text", ["boom", "HTTP Error 404: Not Found", "id vid4291234567 gone"])
def test_is_rate_limited_ignores_other_errors(text):
    assert not is_rate_limited(RuntimeError(text))


def test_ingest_classifies_429_as_rate_limited_and_resets_video_to_pending(conn):
    vid = new_video(conn)
    deps = make_deps(fetcher=FlakyFetcher(RuntimeError(E429)))
    with pytest.raises(RateLimitedError):
        ingest_video(conn, deps, vid)
    assert video(conn) == ("pending", "rate limited, will retry", 0)


def test_ingest_classifies_429_during_download(conn):
    vid = new_video(conn)
    fetcher = FlakyFetcher(RuntimeError(E429), where="download", infos={"vid00000001": info()})
    with pytest.raises(RateLimitedError):
        ingest_video(conn, make_deps(fetcher=fetcher), vid)
    assert video(conn)[0] == "pending"


def test_sync_listing_429_is_rate_limited(conn):
    from tubelore_worker.pipeline import sync_source

    class Lister(FakeLister):
        def list_videos(self, source):
            raise RuntimeError(E429)

    ws = create_workspace(conn, "Main")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    with pytest.raises(RateLimitedError):
        sync_source(conn, make_deps(lister=Lister(Listing(None, None, []))), sid)


# --- runner ---------------------------------------------------------------------------


def test_requeue_does_not_consume_attempt(conn):
    jid = queue.enqueue(conn, "ingest_video", {"video_id": "x"})
    claimed = queue.claim(conn, ["ingest_video"])
    assert claimed.attempts == 1
    requeue(conn, jid, 0, "rate limited")
    assert job(conn) == ("queued", 0, "rate limited")
    assert queue.claim(conn, ["ingest_video"]).attempts == 1


def test_rate_limited_job_is_requeued_without_attempt_and_runner_cools_down(conn):
    queue_ingest(conn)
    slept: list[float] = []
    fetcher = FlakyFetcher(RuntimeError(E429), times=1, infos={"vid00000001": info()})
    fetcher.captions = {"http://x/vid00000001": talk()}
    deps = make_deps(fetcher=fetcher)
    deps.sleep = slept.append
    assert run_jobs(conn, deps, once=True) == 2
    assert slept == [600]
    assert job(conn)[:2] == ("done", 1)
    assert video(conn)[0] == "indexed"


def test_first_429_leaves_job_queued_with_attempts_unchanged(conn):
    queue_ingest(conn)
    deps = make_deps(fetcher=FlakyFetcher(RuntimeError(E429)))
    with pytest.raises(MaxCooldownsReached):
        run_jobs(conn, deps, once=True, max_cooldowns=0)
    state, attempts, err = job(conn)
    assert (state, attempts) == ("queued", 0)
    assert "429" in err or "rate limited" in err
    assert video(conn) == ("pending", "rate limited, will retry", 0)


def test_consecutive_429s_grow_cooldown_capped_then_success_resets(conn):
    for i in range(7):
        queue_ingest(conn, f"vid0000000{i}")
    slept: list[float] = []
    fetcher = FlakyFetcher(RuntimeError(E429), times=6)
    for i in range(7):
        y = f"vid0000000{i}"
        fetcher.infos[y] = info(youtube_id=y)
        fetcher.captions[f"http://x/{y}"] = talk()
    deps = make_deps(fetcher=fetcher)
    deps.sleep = slept.append
    run_jobs(conn, deps, once=True)
    assert slept == [600, 1200, 2400, 4800, 7200, 7200]
    assert conn.execute("select count(*) from jobs where state='done'").fetchone()[0] == 7
    assert conn.execute("select max(attempts) from jobs").fetchone()[0] == 1

    # success resets: another 429 starts again from the base cooldown
    queue_ingest(conn, "vid00000009")
    fetcher.infos["vid00000009"] = info(youtube_id="vid00000009")
    fetcher.captions["http://x/vid00000009"] = talk()
    fetcher.times, fetcher.raised = 1, 0
    slept.clear()
    run_jobs(conn, deps, once=True)
    assert slept == [600]


def test_cooldown_config_is_respected(conn):
    queue_ingest(conn)
    slept: list[float] = []
    deps = make_deps(
        fetcher=FlakyFetcher(RuntimeError(E429), times=3, infos={"vid00000001": info()}),
        cooldown_start_s=10,
        cooldown_factor=3,
        cooldown_cap_s=50,
    )
    deps.fetcher.captions = {"http://x/vid00000001": talk()}
    deps.sleep = slept.append
    run_jobs(conn, deps, once=True)
    assert slept == [10, 30, 50]


def test_once_does_not_treat_cooldown_as_empty_queue(conn):
    queue_ingest(conn)
    deps = make_deps(fetcher=FlakyFetcher(RuntimeError(E429), times=1))
    deps.fetcher.infos = {"vid00000001": info()}
    deps.fetcher.captions = {"http://x/vid00000001": talk()}
    deps.sleep = lambda s: None
    run_jobs(conn, deps, once=True)
    assert video(conn)[0] == "indexed"


def test_max_cooldowns_stops_loop(conn):
    queue_ingest(conn)
    slept: list[float] = []
    deps = make_deps(fetcher=FlakyFetcher(RuntimeError(E429)))
    deps.sleep = slept.append
    with pytest.raises(MaxCooldownsReached) as exc:
        run_jobs(conn, deps, once=True, max_cooldowns=2)
    assert slept == [600, 1200]
    assert exc.value.cooldowns == 2
    assert job(conn)[:2] == ("queued", 0)


def test_genuine_error_still_consumes_attempts_and_fails(conn):
    queue_ingest(conn)
    deps = make_deps(fetcher=FlakyFetcher(RuntimeError("nope")), max_attempts=2)
    slept: list[float] = []
    deps.sleep = slept.append
    assert run_jobs(conn, deps, once=True) == 1
    assert job(conn) == ("queued", 1, "nope")
    conn.execute("update jobs set run_after = now()")
    run_jobs(conn, deps, once=True)
    assert job(conn)[:2] == ("failed", 2)
    assert video(conn)[0] == "failed"
    assert slept == []


# --- politeness -----------------------------------------------------------------------


def test_delay_is_jittered_within_bounds_and_applied_between_caption_requests(conn):
    vid = new_video(conn)
    slept: list[float] = []
    deps = make_deps(fetcher=ok_fetcher("vid00000001"))
    deps.config.request_delay_s = 5
    deps.sleep = slept.append
    for _ in range(40):
        ingest_video(conn, deps, vid)
    assert len(slept) == 80  # before fetch_info and before the caption download
    assert all(3.5 <= s <= 6.5 for s in slept)
    assert len(set(slept)) > 1


def test_zero_delay_never_sleeps(conn):
    vid = new_video(conn)
    slept: list[float] = []
    deps = make_deps(fetcher=ok_fetcher("vid00000001"))
    deps.sleep = slept.append
    ingest_video(conn, deps, vid)
    assert slept == []


# --- retry ----------------------------------------------------------------------------


def seed_failed(conn, wid, yid, error, workspace_source=None):
    """A video in the workspace whose ingest job ended failed."""
    sid = (
        workspace_source
        or conn.execute(
            "insert into sources (workspace_id, kind, youtube_ref) values (%s, 'video', %s) "
            "returning id",
            (wid, yid),
        ).fetchone()[0]
    )
    vid = conn.execute(
        "insert into videos (youtube_id, state, error, attempts) values (%s, 'failed', %s, 3) "
        "returning id",
        (yid, error),
    ).fetchone()[0]
    conn.execute("insert into source_videos (source_id, video_id) values (%s, %s)", (sid, vid))
    jid = queue.enqueue(conn, "ingest_video", {"video_id": str(vid), "youtube_id": yid})
    conn.execute(
        "update jobs set state='failed', attempts=3, last_error=%s where id=%s", (error, jid)
    )
    return vid, jid


def test_retry_requeues_only_this_workspaces_failed_jobs(conn):
    w1, w2 = create_workspace(conn, "A"), create_workspace(conn, "B")
    v1, j1 = seed_failed(conn, w1, "vid00000001", "boom")
    v2, j2 = seed_failed(conn, w2, "vid00000002", "boom")
    assert retry_failed(conn, w1) == 1
    assert job(conn, j1) == ("queued", 0, "boom")
    assert job(conn, j2)[0] == "failed"
    assert video(conn, "vid00000001") == ("pending", None, 0)
    assert video(conn, "vid00000002")[0] == "failed"


def test_retry_only_rate_limited_filters_by_error_text(conn):
    w = create_workspace(conn, "A")
    _, j429 = seed_failed(conn, w, "vid00000001", E429)
    _, jbad = seed_failed(conn, w, "vid00000002", "boom")
    assert retry_failed(conn, w, only_rate_limited=True) == 1
    assert job(conn, j429)[0] == "queued"
    assert job(conn, jbad)[0] == "failed"
    assert video(conn, "vid00000002")[0] == "failed"
    assert retry_failed(conn, w) == 1
    assert job(conn, jbad)[0] == "queued"


def test_retry_is_idempotent_no_duplicate_jobs(conn):
    w = create_workspace(conn, "A")
    vid, j = seed_failed(conn, w, "vid00000001", E429)
    # an older failed duplicate for the same video must not create a second queued job
    queue.enqueue(conn, "ingest_video", {"video_id": str(vid), "youtube_id": "vid00000001"})
    conn.execute("update jobs set state='failed', last_error='old' where state='queued'")
    assert retry_failed(conn, w) == 1
    assert retry_failed(conn, w) == 0
    assert conn.execute("select count(*) from jobs where state='queued'").fetchone()[0] == 1


def test_retry_skips_videos_already_indexed(conn):
    w = create_workspace(conn, "A")
    vid, j = seed_failed(conn, w, "vid00000001", "boom")
    conn.execute("update videos set state='indexed' where id=%s", (vid,))
    assert retry_failed(conn, w) == 0
    assert job(conn, j)[0] == "failed"


# --- CLI ------------------------------------------------------------------------------

cli_runner = CliRunner()


@pytest.fixture
def invoke(conn, db_url, monkeypatch):
    holder = {}

    def use(deps):
        holder["deps"] = deps
        monkeypatch.setattr(cli, "build_deps", lambda: deps)

    use(make_deps())

    def _invoke(*args):
        return cli_runner.invoke(cli.app, ["--database-url", db_url, *args])

    _invoke.use = use
    return _invoke


def test_cli_retry_prints_count_and_is_idempotent(invoke, conn):
    w = create_workspace(conn, "A")
    seed_failed(conn, w, "vid00000001", E429)
    seed_failed(conn, w, "vid00000002", "boom")
    res = invoke("retry", w, "--only-rate-limited")
    assert (res.exit_code, res.stdout) == (0, "requeued 1 jobs\n")
    again = invoke("retry", w, "--only-rate-limited")
    assert (again.exit_code, again.stdout) == (0, "requeued 0 jobs\n")
    assert invoke("retry", w).stdout == "requeued 1 jobs\n"


def test_cli_retry_unknown_workspace(invoke):
    res = invoke("retry", "00000000-0000-0000-0000-000000000000")
    assert res.exit_code == 1
    assert "workspace not found" in res.stderr


def test_cli_run_max_cooldowns_exits_zero_with_message(invoke, conn):
    queue_ingest(conn)
    deps = make_deps(fetcher=FlakyFetcher(RuntimeError(E429)))
    deps.sleep = lambda s: None
    invoke.use(deps)
    res = invoke("run", "--once", "--max-cooldowns", "1")
    assert res.exit_code == 0
    assert re.search(r"giving up after 1 cooldown", res.stdout)
    assert "processed 2 jobs" in res.stdout
    assert job(conn)[:2] == ("queued", 0)


def test_cli_run_delay_option_sets_config(invoke, conn):
    deps = make_deps()
    invoke.use(deps)
    assert invoke("run", "--once", "--delay", "7").exit_code == 0
    assert deps.config.request_delay_s == 7
    invoke("run", "--once")
    assert deps.config.request_delay_s == 5


def test_cli_help_lists_retry():
    res = cli_runner.invoke(cli.app, ["--help"])
    assert "retry" in res.stdout


def test_listed_video_import_still_works():
    assert ListedVideo("a", None, None)
