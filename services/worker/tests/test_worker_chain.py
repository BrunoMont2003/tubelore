"""Provider chain (S2) and faster ingestion (S3): free quotas first, then paid, concurrently."""

import threading
import time
from datetime import UTC, datetime

import httpx
import pytest
from fakes import FakeFetcher, FakeLister, info, make_deps, talk
from tubelore_core.db import connect
from tubelore_worker import chain as chain_module
from tubelore_worker import cli, pipeline, runner
from tubelore_worker.chain import ChainLimits, build_chain, chain_limits
from tubelore_worker.pipeline import add_source, create_workspace, ingest_video
from tubelore_worker.runner import MaxCooldownsReached
from tubelore_worker.transcripts import (
    FetchTranscriptTranscripts,
    SupadataTranscripts,
    make_transcript_provider,
)
from tubelore_worker.youtube import ListedVideo, Listing, RateLimitedError, SourceRef
from typer.testing import CliRunner

NOW = datetime(2026, 12, 18, 10, 0, tzinfo=UTC)
PAUSED = "monthly transcript budget reached"


def ids(n):
    return [f"vid{i:08d}" for i in range(n)]


class FakeApis:
    """Both transcript APIs on one MockTransport; `modes` maps a host to ok or a status."""

    def __init__(self, supadata="ok", fetchtranscript="ok", on_call=None):
        self.modes = {"api.supadata.ai": supadata, "api.fetchtranscript.com": fetchtranscript}
        self.calls: list[tuple[str, str]] = []
        self.on_call = on_call
        self._lock = threading.Lock()
        self.client = httpx.Client(transport=httpx.MockTransport(self._handle))

    @property
    def hosts(self):
        return [("supadata" if h == "api.supadata.ai" else "ft") for h, _ in self.calls]

    def _handle(self, request):
        host = request.url.host
        if host == "api.supadata.ai":
            youtube_id = request.url.params["url"].rsplit("=", 1)[1]
        else:
            youtube_id = request.url.path.rsplit("/", 1)[1]
        with self._lock:
            self.calls.append((host, youtube_id))
        if self.on_call:
            self.on_call()
        mode = self.modes[host]
        if mode != "ok":
            return httpx.Response(mode, json={"error": "x", "message": "x"})
        starts = [i * 10 for i in range(14)]
        if host == "api.supadata.ai":
            content = [
                {"text": f"line {s}", "offset": s * 1000, "duration": 10_000} for s in starts
            ]
            return httpx.Response(200, json={"lang": "en", "content": content})
        segments = [{"text": f"line {s}", "start": s, "duration": 10} for s in starts]
        body = {"video_id": youtube_id, "language": "en", "segments": segments}
        return httpx.Response(200, json=body)


def chain_for(apis, supadata=100, free=100, paid=0):
    limits = ChainLimits(
        supadata_free=supadata, fetchtranscript_free=free, fetchtranscript_paid=paid
    )
    return build_chain("sk", "fk", limits, http=apis.client)


def seed(conn, youtube_ids):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    listing = Listing("UCx", "X", [ListedVideo(y, y, 600) for y in youtube_ids])
    deps = make_deps(lister=FakeLister(listing))
    deps.now = lambda: NOW
    pipeline.sync_source(conn, deps, sid)
    return deps


def used(conn, key):
    row = conn.execute(
        "select requests from transcript_usage where month = '2026-12-01' and provider = %s",
        (key,),
    ).fetchone()
    return row[0] if row else 0


def states(conn):
    return sorted(r[0] for r in conn.execute("select state from videos"))


def paused_jobs(conn):
    return conn.execute(
        "select state, attempts, run_after, last_error from jobs "
        "where kind = 'ingest_video' and last_error is not null"
    ).fetchall()


# --- FetchTranscript provider ---------------------------------------------------------


def test_fetchtranscript_maps_segments_and_sends_key():
    seen = []

    def handler(request):
        seen.append(request)
        body = {
            "video_id": "abc123def45",
            "language": "es",
            "segments": [
                {"text": "Hola a todos", "start": 1.5, "duration": 2.0},
                {"text": "  ", "start": 3.5, "duration": 0.5},
                {"text": "[Música]", "start": 4.0, "duration": 1.0},
                {"text": "bienvenidos", "start": 5.0, "duration": 1.25},
            ],
        }
        return httpx.Response(200, json=body)

    provider = FetchTranscriptTranscripts(
        "fk", http=httpx.Client(transport=httpx.MockTransport(handler))
    )
    result = provider.fetch(info("abc123def45", language="es-US"))
    assert [(s.start, s.end, s.text) for s in result.segments] == [
        (1.5, 3.5, "Hola a todos"),
        (5.0, 6.25, "bienvenidos"),
    ]
    assert result.lang == "es"
    req = seen[0]
    assert req.url.host == "api.fetchtranscript.com"
    assert req.url.path == "/v1/transcripts/abc123def45"
    assert req.headers["x-api-key"] == "fk"
    assert req.url.params["lang"] == "es"


def test_fetchtranscript_status_mapping():
    def provider(status):
        client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(status)))
        return FetchTranscriptTranscripts("fk", http=client)

    assert provider(404).fetch(info()) is None
    with pytest.raises(RateLimitedError):
        provider(429).fetch(info())
    with pytest.raises(RateLimitedError):
        provider(402).fetch(info())  # out of credits: that provider is unusable for a while
    with pytest.raises(RuntimeError, match="unexpected HTTP 503"):
        provider(503).fetch(info())


# --- chain order, quotas, paid limit --------------------------------------------------


def test_chain_spends_free_quotas_first_then_paid_then_waits(conn):
    deps = seed(conn, ids(7))
    apis = FakeApis()
    deps.transcripts = chain_for(apis, supadata=2, free=2, paid=1)
    runner.run_jobs(conn, deps, once=True)
    assert apis.hosts == ["supadata"] * 2 + ["ft"] * 3
    assert (used(conn, "supadata"), used(conn, "fetchtranscript")) == (2, 2)
    assert used(conn, "fetchtranscript-paid") == 1
    assert states(conn) == ["indexed"] * 5 + ["pending"] * 2
    resume = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert paused_jobs(conn) == [("queued", 0, resume, PAUSED)] * 2
    assert pipeline.paused_videos(conn) == 2


def test_paid_limit_defaults_to_zero_and_blocks_paid_calls(conn, monkeypatch):
    for var in (
        "FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT",
        "FETCHTRANSCRIPT_FREE_MONTHLY",
        "SUPADATA_FREE_MONTHLY",
        "TRANSCRIPT_MONTHLY_LIMIT",
    ):
        monkeypatch.delenv(var, raising=False)
    limits = chain_limits()
    assert limits == ChainLimits(100, 100, 0)
    deps = seed(conn, ids(3))
    apis = FakeApis()
    deps.transcripts = build_chain(
        "sk", "fk", ChainLimits(0, 1, limits.fetchtranscript_paid), http=apis.client
    )
    runner.run_jobs(conn, deps, once=True)
    assert apis.hosts == ["ft"]  # the free call; nothing paid was attempted
    assert used(conn, "fetchtranscript-paid") == 0
    assert states(conn) == ["indexed", "pending", "pending"]


def test_chain_limits_read_the_documented_env_vars(monkeypatch):
    monkeypatch.setenv("SUPADATA_FREE_MONTHLY", "7")
    monkeypatch.setenv("FETCHTRANSCRIPT_FREE_MONTHLY", "8")
    monkeypatch.setenv("FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT", "9")
    assert chain_limits() == ChainLimits(7, 8, 9)
    monkeypatch.delenv("SUPADATA_FREE_MONTHLY")
    monkeypatch.setenv("TRANSCRIPT_MONTHLY_LIMIT", "42")  # back-compat with the old variable
    assert chain_limits().supadata_free == 42
    monkeypatch.setenv("FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT", "-1")
    with pytest.raises(ValueError, match="FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT must be"):
        chain_limits()


# --- cooldown per provider ------------------------------------------------------------


def test_429_cools_down_only_that_provider_and_the_chain_moves_on(conn):
    deps = seed(conn, ids(3))
    apis = FakeApis(supadata=429)
    deps.transcripts = chain_for(apis)
    runner.run_jobs(conn, deps, once=True)
    assert apis.hosts == ["supadata", "ft", "ft", "ft"]  # supadata is skipped while cooling
    assert states(conn) == ["indexed"] * 3
    assert used(conn, "fetchtranscript") == 3
    assert paused_jobs(conn) == []


def test_all_providers_cooling_requeues_for_cooldown_not_next_month(conn):
    deps = seed(conn, ids(2))
    apis = FakeApis(supadata=429, fetchtranscript=429)
    deps.transcripts = chain_for(apis)
    with pytest.raises(MaxCooldownsReached):
        runner.run_jobs(conn, deps, once=True, max_cooldowns=0)
    ((state, attempts, run_after, error),) = paused_jobs(conn)
    assert (state, attempts) == ("queued", 0)
    assert error != PAUSED and run_after < datetime(2027, 1, 1, tzinfo=UTC)
    assert states(conn) == ["pending", "pending"]
    assert used(conn, "fetchtranscript") == 0  # 429 is a failed call: not billed


def test_cooling_provider_recovers_after_the_cooldown(conn):
    deps = seed(conn, ids(2))
    apis = FakeApis(supadata=429)
    deps.transcripts = chain_for(apis)
    runner.run_jobs(conn, deps, once=True, max_jobs=2)  # sync + first video
    assert apis.hosts == ["supadata", "ft"]
    apis.modes["api.supadata.ai"] = "ok"
    deps.now = lambda: datetime(2026, 12, 18, 12, 0, tzinfo=UTC)  # past the 600 s cooldown
    runner.run_jobs(conn, deps, once=True)
    assert apis.hosts == ["supadata", "ft", "supadata"]


# --- exhausted ------------------------------------------------------------------------


def test_everything_exhausted_keeps_the_gateway_contract_and_makes_no_calls(conn):
    deps = seed(conn, ids(3))
    apis = FakeApis()
    deps.transcripts = chain_for(apis, supadata=0, free=0, paid=0)
    runner.run_jobs(conn, deps, once=True)
    assert apis.calls == []
    resume = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert paused_jobs(conn) == [("queued", 0, resume, PAUSED)] * 3
    assert states(conn) == ["pending"] * 3


# --- failed calls are not billed ------------------------------------------------------


@pytest.mark.parametrize(
    ("status", "video_state"), [(404, "no_captions"), (500, "failed"), (503, "failed")]
)
def test_fetchtranscript_failed_calls_do_not_consume_quota(conn, status, video_state):
    deps = seed(conn, ids(1))
    apis = FakeApis(fetchtranscript=status)
    deps.transcripts = chain_for(apis, supadata=0, free=5)
    runner.run_jobs(conn, deps, once=True, max_jobs=2)
    assert apis.hosts == ["ft"]
    assert states(conn) == [video_state]
    assert used(conn, "fetchtranscript") == 0


def test_successful_fetchtranscript_call_is_billed_once(conn):
    deps = seed(conn, ids(1))
    deps.transcripts = chain_for(FakeApis(), supadata=0, free=5)
    runner.run_jobs(conn, deps, once=True)
    assert used(conn, "fetchtranscript") == 1


def test_supadata_failed_call_is_still_billed(conn):
    deps = seed(conn, ids(1))
    deps.transcripts = chain_for(FakeApis(supadata=500), free=0)
    runner.run_jobs(conn, deps, once=True, max_jobs=2)
    assert used(conn, "supadata") == 1  # Supadata bills what it receives


# --- configuration and back-compat ----------------------------------------------------


def test_chain_skips_providers_without_key():
    apis = FakeApis()
    only_ft = build_chain("", "fk", ChainLimits(1, 1, 1), http=apis.client)
    assert [s.key for s in only_ft.slots] == ["fetchtranscript", "fetchtranscript-paid"]
    only_sd = build_chain("sk", "", ChainLimits(1, 1, 1), http=apis.client)
    assert [s.key for s in only_sd.slots] == ["supadata"]
    with pytest.raises(ValueError, match="SUPADATA_API_KEY or FETCHTRANSCRIPT_API_KEY"):
        build_chain("", "", ChainLimits(1, 1, 1))


def test_existing_provider_names_still_work():
    fetcher = FakeFetcher()
    supadata = make_transcript_provider("supadata", "sk", fetcher, lambda: None)
    assert isinstance(supadata, SupadataTranscripts)
    assert make_transcript_provider("ytdlp", None, fetcher, lambda: None).paid is False
    with pytest.raises(ValueError, match="TRANSCRIPT_PROVIDER=supadata requires SUPADATA_API_KEY"):
        make_transcript_provider("supadata", "", fetcher, lambda: None)
    chain = make_transcript_provider(
        "chain", "sk", fetcher, lambda: None, fetchtranscript_api_key="fk"
    )
    assert [s.key for s in chain.slots][:2] == ["supadata", "fetchtranscript"]
    with pytest.raises(ValueError, match="use ytdlp, supadata or chain"):
        make_transcript_provider("nope", "sk", fetcher, lambda: None)


def test_legacy_supadata_mode_keeps_its_counter_and_budget(conn):
    deps = seed(conn, ids(3))
    apis = FakeApis()
    deps.transcripts = SupadataTranscripts("sk", http=apis.client)
    deps.config.transcript_monthly_limit = 2
    runner.run_jobs(conn, deps, once=True)
    assert apis.hosts == ["supadata"] * 2
    assert used(conn, "supadata") == 2
    resume = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert paused_jobs(conn) == [("queued", 0, resume, PAUSED)]


# --- speed ----------------------------------------------------------------------------


def test_api_providers_skip_the_politeness_delay(conn):
    deps = seed(conn, ids(1))
    slept = []
    deps.sleep = slept.append
    deps.config.request_delay_s = 5.0
    deps.transcripts = chain_for(FakeApis())
    runner.run_jobs(conn, deps, once=True)
    assert slept == []
    assert states(conn) == ["indexed"]


def test_ytdlp_path_keeps_the_politeness_delay(conn):
    deps = seed(conn, ids(1))
    slept = []
    deps.fetcher = FakeFetcher(
        {"vid00000000": info("vid00000000")}, {"http://x/vid00000000": talk()}
    )
    deps.sleep = slept.append
    deps.config.request_delay_s = 5.0
    runner.run_jobs(conn, deps, once=True)
    assert states(conn) == ["indexed"]
    assert len(slept) >= 1 and all(3.5 <= s <= 6.5 for s in slept)


def test_concurrent_ingest_runs_jobs_in_parallel_without_double_claiming(conn, db_url):
    n = 8
    deps = seed(conn, ids(n))
    barrier = threading.Barrier(4, timeout=10)  # passes only if 4 fetches overlap
    apis = FakeApis(on_call=barrier.wait)
    deps.transcripts = chain_for(apis, supadata=0)  # Supadata is capped at 1 in flight
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    assert sorted(y for _, y in apis.calls) == ids(n)  # every video fetched exactly once
    assert states(conn) == ["indexed"] * n
    assert used(conn, "fetchtranscript") == n
    jobs = conn.execute(
        "select state, attempts, last_error from jobs where kind = 'ingest_video'"
    ).fetchall()
    assert jobs == [("done", 1, None)] * n


def test_concurrency_never_exceeds_the_monthly_quota(conn, db_url):
    deps = seed(conn, ids(12))
    apis = FakeApis()
    deps.transcripts = chain_for(apis, supadata=5, free=0)
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    assert len(apis.calls) == 5
    assert used(conn, "supadata") == 5
    assert states(conn) == ["indexed"] * 5 + ["pending"] * 7
    resume = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert paused_jobs(conn) == [("queued", 0, resume, PAUSED)] * 7


def test_waiting_on_held_reservations_is_bounded_and_not_a_spent_month(conn, monkeypatch):
    monkeypatch.setattr(chain_module, "MAX_WAIT_S", 0.3)
    apis = FakeApis()
    chain = chain_for(apis, supadata=0, free=1)
    assert pipeline.reserve_transcript(conn, "fetchtranscript", 1, NOW)  # the only unit is taken
    chain._held["fetchtranscript"] = 1  # ...and another thread still holds it: may be refunded
    started = time.monotonic()
    with pytest.raises(pipeline.ProvidersBusy, match="transcript providers busy, will retry"):
        chain.fetch_budgeted(conn, info("vid00000000"), NOW)
    assert time.monotonic() - started < 5
    assert apis.calls == [] and used(conn, "fetchtranscript") == 1


class SpyConn:
    """Counts single-row chunk inserts; everything else goes to the real connection."""

    def __init__(self, conn):
        self._conn = conn
        self.single_inserts = 0

    def execute(self, query, *args, **kwargs):
        if "insert into chunks" in str(query):
            self.single_inserts += 1
        return self._conn.execute(query, *args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._conn, name)


def test_chunks_are_inserted_in_one_batch_with_the_same_rows(conn):
    deps = seed(conn, ids(1))
    deps.fetcher = FakeFetcher(
        {"vid00000000": info("vid00000000")}, {"http://x/vid00000000": talk(40)}
    )
    video_id = str(conn.execute("select id from videos").fetchone()[0])
    spy = SpyConn(conn)
    ingest_video(spy, deps, video_id)
    rows = conn.execute(
        "select ord, start_s, end_s, text, language, jsonb_array_length(segments) "
        "from chunks where video_id = %s order by ord",
        (video_id,),
    ).fetchall()
    assert len(rows) > 3
    assert [r[0] for r in rows] == list(range(len(rows)))
    assert rows[0][1] == 0 and "line number 0" in rows[0][3] and rows[0][4] == "en"
    assert all(r[5] > 0 for r in rows)
    assert spy.single_inserts == 0
    ingest_video(spy, deps, video_id)  # re-ingest replaces, never duplicates
    assert conn.execute("select count(*) from chunks").fetchone()[0] == len(rows)


# --- budget CLI -----------------------------------------------------------------------


def test_cli_budget_shows_usage_per_provider(conn, db_url, monkeypatch):
    for var, value in {
        "TRANSCRIPT_PROVIDER": "chain",
        "SUPADATA_API_KEY": "sk",
        "FETCHTRANSCRIPT_API_KEY": "fk",
        "SUPADATA_FREE_MONTHLY": "100",
        "FETCHTRANSCRIPT_FREE_MONTHLY": "100",
        "FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT": "5",
        "OWNER_LLM_MONTHLY_USD": "2",
    }.items():
        monkeypatch.setenv(var, value)
    cli.get_settings.cache_clear()
    month = datetime.now(UTC).date().replace(day=1)
    for key, n in (("supadata", 6), ("fetchtranscript", 100), ("fetchtranscript-paid", 1)):
        conn.execute(
            "insert into transcript_usage (month, provider, requests) values (%s, %s, %s)",
            (month, key, n),
        )
    res = CliRunner().invoke(cli.app, ["--database-url", db_url, "budget"])
    cli.get_settings.cache_clear()
    assert res.exit_code == 0
    assert res.stdout == (
        "transcripts supadata\t6 / 100\n"
        "transcripts fetchtranscript\t100 / 100\n"
        "transcripts fetchtranscript (paid)\t1 / 5\n"
        "paused videos\t0\n"
        "llm spend this month\t$0.00 / $2\n"
    )


# --- review fixes: refunds under concurrency, billed 200s, per-provider caps, serial listings ---


class FirstCallsFail(FakeApis):
    def __init__(self, n, status):
        super().__init__()
        self.left, self.status = n, status

    def _handle(self, request):
        time.sleep(0.1)
        with self._lock:
            fail = request.url.host == "api.fetchtranscript.com" and self.left > 0
            self.left -= fail
        return httpx.Response(self.status, json={}) if fail else super()._handle(request)


def test_concurrent_refunds_do_not_park_jobs_while_free_quota_remains(conn, db_url):
    deps = seed(conn, ids(12))
    apis = FirstCallsFail(3, 404)
    deps.transcripts = chain_for(apis, supadata=0, free=3, paid=0)
    runner.run_jobs(conn, deps, once=True, concurrency=8, connect_factory=lambda: connect(db_url))
    assert used(conn, "fetchtranscript") == 3
    assert len(paused_jobs(conn)) == 6
    assert states(conn).count("no_captions") == 3
    assert states(conn).count("indexed") == 3


def test_noise_only_200_is_billed_and_counts_against_paid_limit(conn):
    deps = seed(conn, ids(4))
    calls = []

    def handler(request):
        calls.append(1)
        body = {"language": "en", "segments": [{"text": "[Music]", "start": 0, "duration": 5}]}
        return httpx.Response(200, json=body)

    apis = FakeApis()
    apis.client = httpx.Client(transport=httpx.MockTransport(handler))
    deps.transcripts = chain_for(apis, supadata=0, free=0, paid=1)
    runner.run_jobs(conn, deps, once=True)
    assert len(calls) == 1 and used(conn, "fetchtranscript-paid") == 1
    assert states(conn).count("no_captions") == 1
    resume = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
    assert paused_jobs(conn) == [("queued", 0, resume, PAUSED)] * 3


class SlowApis(FakeApis):
    """Records the most requests in flight at once per host."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self.now_in = {}
        self.peak = {}

    def _handle(self, request):
        host = request.url.host
        with self._lock:
            self.now_in[host] = self.now_in.get(host, 0) + 1
            self.peak[host] = max(self.peak.get(host, 0), self.now_in[host])
        time.sleep(0.05)
        try:
            return super()._handle(request)
        finally:
            with self._lock:
                self.now_in[host] -= 1


def test_supadata_is_capped_at_one_call_in_flight(conn, db_url):
    deps = seed(conn, ids(8))
    apis = SlowApis()
    deps.transcripts = build_chain("sk", "", ChainLimits(100, 0, 0), http=apis.client)
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    assert apis.peak == {"api.supadata.ai": 1}
    assert states(conn) == ["indexed"] * 8
    assert used(conn, "supadata") == 8


def test_fetchtranscript_keeps_running_in_parallel(conn, db_url):
    deps = seed(conn, ids(8))
    apis = SlowApis()
    deps.transcripts = chain_for(apis, supadata=0, free=100)
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    assert apis.peak["api.fetchtranscript.com"] > 1
    assert states(conn) == ["indexed"] * 8


class SlowLister:
    def __init__(self):
        self.lock = threading.Lock()
        self.now_in = 0
        self.peak = 0
        self.calls = 0

    def list_videos(self, source):
        with self.lock:
            self.now_in += 1
            self.calls += 1
            self.peak = max(self.peak, self.now_in)
        time.sleep(0.1)
        with self.lock:
            self.now_in -= 1
        return Listing("UCx", "X", [])


def test_source_listings_never_run_in_parallel(conn, db_url):
    ws = create_workspace(conn, "w")
    for i in range(6):
        add_source(conn, ws, SourceRef("channel", f"@c{i}"))
    lister = SlowLister()
    deps = make_deps(lister=lister)
    deps.transcripts = chain_for(FakeApis())
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    assert lister.calls == 6
    assert lister.peak == 1
    assert conn.execute("select count(*) from jobs where state = 'done'").fetchone()[0] == 6


RESUME = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)


@pytest.mark.parametrize("n", [4, 8])
def test_paid_limit_holds_at_high_concurrency(conn, db_url, n):
    deps = seed(conn, ids(12))
    apis = SlowApis()
    deps.transcripts = chain_for(apis, supadata=0, free=0, paid=3)
    runner.run_jobs(conn, deps, once=True, concurrency=n, connect_factory=lambda: connect(db_url))
    assert len(apis.calls) == 3 and used(conn, "fetchtranscript-paid") == 3
    assert paused_jobs(conn) == [("queued", 0, RESUME, PAUSED)] * 9


def test_paid_refunds_under_concurrency_bill_exactly_the_limit(conn, db_url):
    deps = seed(conn, ids(12))
    deps.transcripts = chain_for(FirstCallsFail(5, 404), supadata=0, free=0, paid=3)
    runner.run_jobs(conn, deps, once=True, concurrency=8, connect_factory=lambda: connect(db_url))
    assert used(conn, "fetchtranscript-paid") == 3
    assert states(conn).count("indexed") == 3 and states(conn).count("no_captions") == 5
    assert paused_jobs(conn) == [("queued", 0, RESUME, PAUSED)] * 4


def test_slow_refund_requeues_busy_shortly_not_next_month(conn, db_url, monkeypatch):
    monkeypatch.setattr(chain_module, "MAX_WAIT_S", 0.3)

    class Slow(FirstCallsFail):
        def _handle(self, request):
            time.sleep(1.0)
            return super()._handle(request)

    deps = seed(conn, ids(4))
    deps.transcripts = chain_for(Slow(1, 404), supadata=0, free=1, paid=0)
    before = datetime.now(UTC)
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    busy = [r for r in paused_jobs(conn) if r[3] == "transcript providers busy, will retry"]
    assert busy
    assert all(
        s == "queued" and a == 0 and 20 < (ra - before).total_seconds() < 45 for s, a, ra, _ in busy
    )


def test_held_supadata_reservation_never_delays_a_spent_month(conn, db_url, monkeypatch):
    """Supadata keeps every request, so its in-flight call can never free a unit."""
    monkeypatch.setattr(chain_module, "MAX_WAIT_S", 0.3)

    class VerySlow(SlowApis):
        def _handle(self, request):
            time.sleep(1.5)
            return super()._handle(request)

    deps = seed(conn, ids(4))
    deps.transcripts = chain_for(VerySlow(), supadata=1, free=0, paid=0)
    runner.run_jobs(conn, deps, once=True, concurrency=4, connect_factory=lambda: connect(db_url))
    assert paused_jobs(conn) == [("queued", 0, RESUME, PAUSED)] * 3
