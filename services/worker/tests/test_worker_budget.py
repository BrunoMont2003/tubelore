import multiprocessing as mp
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime

import httpx
import pytest
from fakes import FakeFetcher, FakeLister, info, make_deps, talk
from tubelore_core.db import connect
from tubelore_worker import cli, pipeline, runner
from tubelore_worker.pipeline import add_source, create_workspace
from tubelore_worker.transcripts import SupadataTranscripts
from tubelore_worker.youtube import ListedVideo, Listing, SourceRef
from typer.testing import CliRunner

NOW = datetime(2026, 12, 18, 10, 0, tzinfo=UTC)
PAUSED = "monthly transcript budget reached"
IDS = ["vid00000001", "vid00000002", "vid00000003"]


def supadata():
    calls = []

    def handler(request):
        calls.append(request)
        body = {
            "lang": "en",
            "content": [
                {"text": f"line {i}", "offset": i * 10_000, "duration": 10_000} for i in range(14)
            ],
        }
        return httpx.Response(200, json=body)

    return SupadataTranscripts(
        "sk", http=httpx.Client(transport=httpx.MockTransport(handler))
    ), calls


def setup(conn, limit, provider="supadata", now=NOW):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    listing = Listing("UCx", "X", [ListedVideo(y, y, 600) for y in IDS])
    fetcher = FakeFetcher({y: info(y) for y in IDS}, {f"http://x/{y}": talk() for y in IDS})
    deps = make_deps(lister=FakeLister(listing), fetcher=fetcher, transcript_monthly_limit=limit)
    deps.now = lambda: now
    calls = []
    if provider == "supadata":
        deps.transcripts, calls = supadata()
    return sid, deps, calls


def used(conn, month=date(2026, 12, 1), provider="supadata"):
    row = conn.execute(
        "select requests from transcript_usage where month = %s and provider = %s",
        (month, provider),
    ).fetchone()
    return row[0] if row else 0


def test_budget_reached_mid_batch_requeues_rest_for_next_month(conn):
    _, deps, calls = setup(conn, 2)
    runner.run_jobs(conn, deps, once=True)
    assert len(calls) == 2
    assert used(conn) == 2
    states = dict(conn.execute("select youtube_id, state from videos").fetchall())
    assert sorted(states.values()) == ["indexed", "indexed", "pending"]
    job = conn.execute(
        "select state, attempts, run_after, last_error from jobs where kind = 'ingest_video' "
        "and last_error is not null"
    ).fetchall()
    assert job == [("queued", 0, datetime(2027, 1, 1, 0, 5, tzinfo=UTC), PAUSED)]
    paused_video = conn.execute("select state, attempts, error from videos where state='pending'")
    assert paused_video.fetchall() == [("pending", 0, None)]


def test_exhausted_budget_makes_no_further_requests_even_to_youtube(conn):
    _, deps, calls = setup(conn, 0)
    runner.run_jobs(conn, deps, once=True)
    assert calls == []
    assert deps.fetcher.info_calls == []
    assert used(conn) == 0
    rows = conn.execute(
        "select attempts, last_error from jobs where kind='ingest_video' order by id"
    ).fetchall()
    assert rows == [(0, PAUSED)] * 3


def test_december_rollover_targets_january_first(conn):
    now = datetime(2026, 12, 31, 23, 59, tzinfo=UTC)
    assert pipeline.next_month_start(now) == datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert pipeline.next_month_start(datetime(2026, 2, 3, tzinfo=UTC)) == datetime(
        2026, 3, 1, 0, 5, tzinfo=UTC
    )


def test_new_month_resets_the_budget(conn):
    _, deps, calls = setup(conn, 2)
    runner.run_jobs(conn, deps, once=True)
    assert len(calls) == 2
    conn.execute("update jobs set run_after = now() where last_error is not null")
    deps.now = lambda: datetime(2027, 1, 1, 0, 6, tzinfo=UTC)
    runner.run_jobs(conn, deps, once=True)
    assert len(calls) == 3
    assert used(conn, date(2027, 1, 1)) == 1
    assert used(conn) == 2
    assert conn.execute("select count(*) from videos where state = 'indexed'").fetchone()[0] == 3


def test_ytdlp_provider_is_never_counted(conn):
    _, deps, _ = setup(conn, 0, provider="ytdlp")
    runner.run_jobs(conn, deps, once=True)
    assert conn.execute("select count(*) from videos where state = 'indexed'").fetchone()[0] == 3
    assert conn.execute("select count(*) from transcript_usage").fetchone()[0] == 0


def test_reserve_is_atomic_and_stops_at_limit(conn):
    results = [pipeline.reserve_transcript(conn, "supadata", 2, NOW) for _ in range(4)]
    assert results == [True, True, False, False]
    assert used(conn) == 2
    assert pipeline.reserve_transcript(conn, "supadata", 0, NOW) is False
    assert pipeline.reserve_transcript(conn, "other", 1, NOW) is True


def test_two_workers_at_the_edge_never_exceed_the_limit(conn, db_url):
    limit = 7

    def worker(_):
        with connect(db_url) as c:
            return sum(pipeline.reserve_transcript(c, "supadata", limit, NOW) for _ in range(10))

    with ThreadPoolExecutor(max_workers=4) as pool:
        granted = sum(pool.map(worker, range(4)))
    assert granted == limit
    assert used(conn) == limit


@pytest.mark.parametrize("raw", ["-1", "abc", "1.5"])
def test_invalid_limit_has_a_clear_error(monkeypatch, raw):
    monkeypatch.setenv("TRANSCRIPT_MONTHLY_LIMIT", raw)
    with pytest.raises(ValueError, match="TRANSCRIPT_MONTHLY_LIMIT must be a non-negative integer"):
        pipeline.transcript_monthly_limit()


def test_limit_defaults_to_100_and_allows_zero(monkeypatch):
    monkeypatch.delenv("TRANSCRIPT_MONTHLY_LIMIT", raising=False)
    assert pipeline.transcript_monthly_limit() == 100
    monkeypatch.setenv("TRANSCRIPT_MONTHLY_LIMIT", "0")
    assert pipeline.transcript_monthly_limit() == 0


@pytest.fixture
def invoke(conn, db_url):
    def _invoke(*args):
        return CliRunner().invoke(cli.app, ["--database-url", db_url, *args])

    return _invoke


def test_cli_budget_output(conn, invoke, monkeypatch):
    monkeypatch.setenv("TRANSCRIPT_MONTHLY_LIMIT", "2")
    monkeypatch.setenv("OWNER_LLM_MONTHLY_USD", "2")
    empty = invoke("budget")
    assert (empty.exit_code, empty.stdout) == (
        0,
        "transcripts this month\t0 / 2\npaused videos\t0\nllm spend this month\t$0.00 / $2\n",
    )
    _, deps, _ = setup(conn, 2, now=datetime.now(UTC))
    runner.run_jobs(conn, deps, once=True)
    out = invoke("budget")
    assert out.exit_code == 0
    assert out.stdout == (
        "transcripts this month\t2 / 2\npaused videos\t1\nllm spend this month\t$0.00 / $2\n"
    )


def test_cli_budget_invalid_limit_errors(invoke, monkeypatch):
    monkeypatch.setenv("TRANSCRIPT_MONTHLY_LIMIT", "-3")
    res = invoke("budget")
    assert res.exit_code == 1
    assert "error: TRANSCRIPT_MONTHLY_LIMIT must be a non-negative integer" in res.stderr


def test_cli_budget_help():
    res = CliRunner().invoke(cli.app, ["budget", "--help"])
    assert res.exit_code == 0
    assert "TRANSCRIPT_MONTHLY_LIMIT" in res.stdout


# --- several worker processes -----------------------------------------------------------

MANY = [f"vid{i:08d}" for i in range(30)]


def _process_worker(db_url, limit, calls, status):
    """One worker process: its own DB connection and its own fake Supadata."""

    def handler(request):
        with calls.get_lock():
            calls.value += 1
        if status != 200:
            return httpx.Response(status, json={})
        content = [
            {"text": f"line {i}", "offset": i * 10_000, "duration": 10_000} for i in range(14)
        ]
        return httpx.Response(200, json={"lang": "en", "content": content})

    fetcher = FakeFetcher({y: info(y) for y in MANY}, {f"http://x/{y}": talk() for y in MANY})
    deps = make_deps(fetcher=fetcher, transcript_monthly_limit=limit)
    deps.now = lambda: NOW
    deps.transcripts = SupadataTranscripts(
        "sk", http=httpx.Client(transport=httpx.MockTransport(handler))
    )
    with connect(db_url) as c:
        runner.run_jobs(c, deps, once=True, kinds=[pipeline.INGEST_VIDEO])


def _run_processes(db_url, limit, calls, status=200, n=3):
    ctx = mp.get_context("spawn")
    procs = [
        ctx.Process(target=_process_worker, args=(db_url, limit, calls, status)) for _ in range(n)
    ]
    for p in procs:
        p.start()
    for p in procs:
        p.join(120)
    assert [p.exitcode for p in procs] == [0] * n


def _seed_many(conn):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    listing = Listing("UCx", "X", [ListedVideo(y, y, 600) for y in MANY])
    pipeline.sync_source(conn, make_deps(lister=FakeLister(listing)), sid)
    return ws


def test_three_processes_never_exceed_the_monthly_limit(conn, db_url):
    _seed_many(conn)
    calls = mp.get_context("spawn").Value("i", 0)
    _run_processes(db_url, 7, calls)
    assert calls.value == 7
    assert used(conn) == 7
    assert conn.execute("select count(*) from videos where state = 'indexed'").fetchone()[0] == 7
    paused = conn.execute(
        "select count(*), min(run_after), max(run_after), min(attempts), min(last_error) "
        "from jobs where kind = 'ingest_video' and state = 'queued'"
    ).fetchone()
    resume = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert paused == (23, resume, resume, 0, PAUSED)


def test_provider_errors_across_repeated_retries_never_exceed_the_limit(conn, db_url):
    ws = _seed_many(conn)
    calls = mp.get_context("spawn").Value("i", 0)
    for _ in range(4):
        _run_processes(db_url, 7, calls, status=500)
        pipeline.retry_failed(conn, ws)
        conn.execute("update jobs set run_after = now() where state = 'queued'")
    assert calls.value == 7
    assert used(conn) == 7


def test_cli_budget_llm_spend_line(conn, invoke, monkeypatch):
    monkeypatch.setenv("TRANSCRIPT_MONTHLY_LIMIT", "2")
    monkeypatch.setenv("OWNER_LLM_MONTHLY_USD", "2")
    empty = invoke("budget")
    assert empty.exit_code == 0
    assert empty.stdout.splitlines()[-1] == "llm spend this month\t$0.00 / $2"
    month = datetime.now(UTC).date().replace(day=1)
    conn.execute("insert into llm_spend (month, usd) values (%s, 1.234567)", (month,))
    conn.execute("insert into llm_spend (month, usd) values (%s, 9)", (date(2020, 1, 1),))
    out = invoke("budget")
    assert out.exit_code == 0
    assert out.stdout == (
        "transcripts this month\t0 / 2\npaused videos\t0\nllm spend this month\t$1.23 / $2\n"
    )
