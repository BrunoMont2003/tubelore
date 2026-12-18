import pytest
from fakes import CountingEmbedder, FakeFetcher, FakeLister, info, make_deps, talk
from tubelore_core import queue
from tubelore_worker.pipeline import add_source, create_workspace, ingest_video, sync_source
from tubelore_worker.youtube import CaptionTrack, ListedVideo, Listing, SourceRef


def video_row(conn, yid):
    return conn.execute(
        "select id, state, error, attempts, title, language, duration_s from videos "
        "where youtube_id=%s",
        (yid,),
    ).fetchone()


def chunk_rows(conn, video_id):
    return conn.execute(
        "select ord, start_s, end_s, text, language, segments from chunks "
        "where video_id=%s order by ord",
        (video_id,),
    ).fetchall()


def ingest_jobs(conn, states=("queued", "running")):
    return conn.execute(
        "select payload from jobs where kind='ingest_video' and state = any(%s)", (list(states),)
    ).fetchall()


def new_video(conn, yid="vid00000001"):
    return conn.execute(
        "insert into videos (youtube_id) values (%s) returning id", (yid,)
    ).fetchone()[0]


def test_add_source_is_idempotent_and_enqueues_sync(conn):
    ws = create_workspace(conn, "Main")
    s1 = add_source(conn, ws, SourceRef("channel", "@x"))
    s2 = add_source(conn, ws, SourceRef("channel", "@x"))
    assert s1 == s2
    assert conn.execute("select count(*) from sources").fetchone()[0] == 1
    assert conn.execute("select count(*) from jobs where kind='sync_source'").fetchone()[0] == 1


def test_add_source_unknown_workspace_raises(conn):
    with pytest.raises(LookupError):
        add_source(conn, "00000000-0000-0000-0000-000000000000", SourceRef("video", "abc"))


def test_sync_source_upserts_and_does_not_duplicate_jobs(conn):
    ws = create_workspace(conn, "Main")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    listing = Listing(
        "UCchan",
        "Chan",
        [
            ListedVideo("aaaaaaaaaaa", "A", 600),
            ListedVideo("bbbbbbbbbbb", "B", 700),
            ListedVideo("liveliveliv", "Live", None),
            ListedVideo(
                "shortshorts", "Short", 20, url="https://www.youtube.com/shorts/shortshorts"
            ),
        ],
    )
    deps = make_deps(lister=FakeLister(listing))
    assert sync_source(conn, deps, sid) == 2
    assert sync_source(conn, deps, sid) == 0
    assert conn.execute("select count(*) from videos").fetchone()[0] == 2
    assert conn.execute("select count(*) from source_videos").fetchone()[0] == 2
    assert len(ingest_jobs(conn)) == 2
    title, yid, synced = conn.execute(
        "select title, youtube_id, last_synced_at from sources where id=%s", (sid,)
    ).fetchone()
    assert (title, yid) == ("Chan", "UCchan") and synced is not None


def test_sync_skips_indexed_and_no_captions_and_failed(conn):
    ws = create_workspace(conn, "Main")
    sid = add_source(conn, ws, SourceRef("playlist", "PL1"))
    listing = Listing("PL1", "List", [ListedVideo(y * 11, y, 100) for y in ("a", "b", "c")])
    deps = make_deps(lister=FakeLister(listing))
    sync_source(conn, deps, sid)
    conn.execute("update jobs set state='done' where kind='ingest_video'")
    conn.execute("update videos set state='indexed' where youtube_id=%s", ("a" * 11,))
    conn.execute("update videos set state='no_captions' where youtube_id=%s", ("b" * 11,))
    conn.execute("update videos set state='failed' where youtube_id=%s", ("c" * 11,))
    assert sync_source(conn, deps, sid) == 0  # failed videos wait for `tubelore-worker retry`
    assert ingest_jobs(conn) == []


def test_sync_single_video_source_needs_no_listing(conn):
    ws = create_workspace(conn, "Main")
    sid = add_source(conn, ws, SourceRef("video", "kIMoP25meEo"))
    lister = FakeLister(Listing(None, None, []))
    assert sync_source(conn, make_deps(lister=lister), sid) == 1
    assert lister.calls == []
    assert video_row(conn, "kIMoP25meEo") is not None


def test_ingest_end_to_end_stores_chunks_with_embeddings(conn):
    vid = new_video(conn)
    emb = CountingEmbedder()
    fetcher = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()})
    ingest_video(conn, make_deps(fetcher=fetcher, embedder=emb), vid)
    _, state, error, _, title, lang, dur = video_row(conn, "vid00000001")
    assert (state, error, title, lang, dur) == ("indexed", None, "Original title", "en", 140)
    rows = chunk_rows(conn, vid)
    assert len(rows) > 1
    assert rows[0][1:3] == (0.0, 60.0) and rows[0][4] == "en"
    assert rows[0][5][0] == {"start": 0.0, "end": 10.0, "text": "line number 0"}
    stored = conn.execute(
        "select embedding::text from chunks where video_id=%s and ord=0", (vid,)
    ).fetchone()[0]
    expected = emb.embed_documents([rows[0][3]])[0]
    got = [float(x) for x in stored.strip("[]").split(",")]
    assert got == pytest.approx(expected, abs=1e-5)


def test_ingest_embeds_in_batches(conn):
    vid = new_video(conn)
    emb = CountingEmbedder()
    fetcher = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk(60)})
    ingest_video(conn, make_deps(fetcher=fetcher, embedder=emb, embed_batch=4), vid)
    n = conn.execute("select count(*) from chunks where video_id=%s", (vid,)).fetchone()[0]
    assert sum(emb.batches) == n and max(emb.batches) == 4 and len(emb.batches) > 1


def test_ingest_strips_sponsor_segments(conn):
    vid = new_video(conn)
    fetcher = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk(14)})
    ingest_video(conn, make_deps(fetcher=fetcher, skips=[(30.0, 60.0)]), vid)
    text = " ".join(r[3] for r in chunk_rows(conn, vid))
    for gone in (3, 4, 5):
        assert f"line number {gone}" not in text
    assert "line number 2" in text and "line number 6" in text


def test_reingest_replaces_chunks_without_duplicates(conn):
    vid = new_video(conn)
    deps = make_deps(fetcher=FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()}))
    ingest_video(conn, deps, vid)
    first = chunk_rows(conn, vid)
    deps2 = make_deps(
        fetcher=FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk(7)})
    )
    ingest_video(conn, deps2, vid)
    second = chunk_rows(conn, vid)
    assert len(second) < len(first)
    assert [r[0] for r in second] == list(range(len(second)))


def test_no_captions_sets_state_and_no_chunks(conn):
    vid = new_video(conn)
    fetcher = FakeFetcher({"vid00000001": info(tracks=[CaptionTrack("en", "http://x/t", "auto")])})
    ingest_video(conn, make_deps(fetcher=fetcher), vid)
    assert video_row(conn, "vid00000001")[1] == "no_captions"
    assert chunk_rows(conn, vid) == []


def test_all_segments_sponsored_means_no_captions(conn):
    vid = new_video(conn)
    fetcher = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk(3)})
    ingest_video(conn, make_deps(fetcher=fetcher, skips=[(0.0, 100.0)]), vid)
    assert video_row(conn, "vid00000001")[1] == "no_captions"


@pytest.mark.parametrize("where", ["download", "embed"])
def test_failure_marks_failed_and_keeps_existing_chunks(conn, where):
    vid = new_video(conn)
    ok = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()})
    ingest_video(conn, make_deps(fetcher=ok), vid)
    before = chunk_rows(conn, vid)
    boom = RuntimeError("boom")
    bad = make_deps(
        fetcher=FakeFetcher(
            {"vid00000001": info()},
            {"http://x/vid00000001": talk(5)},
            fail_download=boom if where == "download" else None,
        ),
        embedder=CountingEmbedder(fail=boom if where == "embed" else None),
    )
    with pytest.raises(RuntimeError, match="boom"):
        ingest_video(conn, bad, vid)
    _, state, error, attempts, *_ = video_row(conn, "vid00000001")
    assert (state, error, attempts) == ("failed", "boom", 1)
    assert chunk_rows(conn, vid) == before
    with pytest.raises(RuntimeError):
        ingest_video(conn, bad, vid)
    assert video_row(conn, "vid00000001")[3] == 2


def test_request_delay_sleeps_before_fetching(conn):
    vid = new_video(conn)
    slept = []
    deps = make_deps(fetcher=FakeFetcher({"vid00000001": info(tracks=[])}))
    deps.config.request_delay_s = 1.5
    deps.sleep = slept.append
    ingest_video(conn, deps, vid)
    assert len(slept) == 1 and 1.5 * 0.7 <= slept[0] <= 1.5 * 1.3


def test_run_jobs_processes_sync_then_ingest_and_exits_when_empty(conn):
    from tubelore_worker.runner import run_jobs

    ws = create_workspace(conn, "Main")
    add_source(conn, ws, SourceRef("video", "vid00000001"))
    fetcher = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()})
    deps = make_deps(fetcher=fetcher)
    assert run_jobs(conn, deps, once=True) == 2
    assert video_row(conn, "vid00000001")[1] == "indexed"
    assert conn.execute("select count(*) from jobs where state='done'").fetchone()[0] == 2


def test_run_jobs_max_jobs_and_kinds(conn):
    from tubelore_worker.runner import run_jobs

    ws = create_workspace(conn, "Main")
    add_source(conn, ws, SourceRef("video", "vid00000001"))
    deps = make_deps(fetcher=FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()}))
    assert run_jobs(conn, deps, once=True, kinds=["ingest_video"]) == 0
    assert run_jobs(conn, deps, once=True, max_jobs=1) == 1
    assert conn.execute("select count(*) from jobs where state='queued'").fetchone()[0] == 1


def test_run_jobs_failure_retries_with_backoff_then_fails(conn):
    from tubelore_worker.runner import run_jobs

    vid = new_video(conn)
    queue.enqueue(conn, "ingest_video", {"video_id": str(vid), "youtube_id": "vid00000001"})
    deps = make_deps(
        fetcher=FakeFetcher({"vid00000001": info()}, fail_download=RuntimeError("nope")),
        max_attempts=3,
    )
    assert run_jobs(conn, deps, once=True) == 1
    state, attempts, err = conn.execute("select state, attempts, last_error from jobs").fetchone()
    assert (state, attempts, err) == ("queued", 1, "nope")
    assert video_row(conn, "vid00000001")[1] == "failed"
    conn.execute("update jobs set run_after = now(), attempts = 2")
    run_jobs(conn, deps, once=True)
    assert conn.execute("select state from jobs").fetchone()[0] == "failed"


# --- per-owner video cap (S8) ---


def owner_source(conn, email="ana@example.com", kind="channel", ref="@x"):
    uid = str(
        conn.execute(
            "insert into users (name, email) values ('Ana', %s) "
            "on conflict (email) do update set name = users.name returning id",
            (email,),
        ).fetchone()[0]
    )
    ws = create_workspace(conn, "Mine", uid)
    return uid, add_source(conn, ws, SourceRef(kind, ref))


def listing_of(*ids):
    return Listing("UCchan", "Chan", [ListedVideo(i, i, 600) for i in ids])


def vid(n):
    return f"vid{n:08d}"


def skipped(conn, sid):
    return conn.execute("select skipped_videos from sources where id=%s", (sid,)).fetchone()[0]


def requested_by_count(conn, uid):
    return conn.execute("select count(*) from videos where requested_by=%s", (uid,)).fetchone()[0]


def set_limit(conn, uid, max_videos):
    conn.execute("insert into user_limits (user_id, max_videos) values (%s, %s)", (uid, max_videos))


def test_cap_reached_mid_listing_creates_newest_first_and_skips_rest(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "2")
    uid, sid = owner_source(conn)
    ids = [vid(i) for i in range(4)]
    deps = make_deps(lister=FakeLister(listing_of(*ids)))
    assert sync_source(conn, deps, sid) == 2
    rows = conn.execute("select youtube_id, requested_by from videos order by youtube_id")
    assert [(y, str(r)) for y, r in rows] == [(ids[0], uid), (ids[1], uid)]
    assert conn.execute("select count(*) from source_videos").fetchone()[0] == 2
    assert len(ingest_jobs(conn)) == 2
    assert skipped(conn, sid) == 2


def test_no_skips_sets_zero(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "5")
    uid, sid = owner_source(conn)
    conn.execute("update sources set skipped_videos = 7 where id=%s", (sid,))
    sync_source(conn, make_deps(lister=FakeLister(listing_of(vid(0), vid(1)))), sid)
    assert skipped(conn, sid) == 0
    assert requested_by_count(conn, uid) == 2


def test_default_limit_is_300(conn, monkeypatch):
    monkeypatch.delenv("MAX_VIDEOS_PER_USER", raising=False)
    uid, sid = owner_source(conn)
    ids = [vid(i) for i in range(302)]
    sync_source(conn, make_deps(lister=FakeLister(listing_of(*ids))), sid)
    assert requested_by_count(conn, uid) == 300
    assert skipped(conn, sid) == 2


def test_shared_existing_videos_link_for_free_and_do_not_count(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "1")
    uid, sid = owner_source(conn)
    other = str(
        conn.execute(
            "insert into users (name, email) values ('Bo', 'bo@example.com') returning id"
        ).fetchone()[0]
    )
    for i in (0, 1):
        conn.execute(
            "insert into videos (youtube_id, state, requested_by) values (%s, 'indexed', %s)",
            (vid(i), other),
        )
    ids = [vid(0), vid(1), vid(2), vid(3)]
    assert sync_source(conn, make_deps(lister=FakeLister(listing_of(*ids))), sid) == 1
    assert conn.execute("select count(*) from source_videos").fetchone()[0] == 3
    assert requested_by_count(conn, uid) == 1
    assert requested_by_count(conn, other) == 2  # keeps the original requester
    assert skipped(conn, sid) == 1


def test_second_sync_after_limit_links_existing_only(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "2")
    uid, sid = owner_source(conn)
    ids = [vid(i) for i in range(4)]
    deps = make_deps(lister=FakeLister(listing_of(*ids)))
    sync_source(conn, deps, sid)
    assert sync_source(conn, deps, sid) == 0
    assert conn.execute("select count(*) from videos").fetchone()[0] == 2
    assert requested_by_count(conn, uid) == 2
    assert skipped(conn, sid) == 2
    assert len(ingest_jobs(conn)) == 2


def test_cap_counts_across_the_owners_sources(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "3")
    uid, s1 = owner_source(conn, ref="@a")
    ws2 = create_workspace(conn, "Second", uid)
    s2 = add_source(conn, ws2, SourceRef("channel", "@b"))
    sync_source(conn, make_deps(lister=FakeLister(listing_of(vid(0), vid(1)))), s1)
    sync_source(conn, make_deps(lister=FakeLister(listing_of(vid(2), vid(3)))), s2)
    assert requested_by_count(conn, uid) == 3
    assert skipped(conn, s1) == 0 and skipped(conn, s2) == 1


def test_ownerless_source_is_uncapped(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "1")
    ws = create_workspace(conn, "Legacy")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    ids = [vid(i) for i in range(4)]
    assert sync_source(conn, make_deps(lister=FakeLister(listing_of(*ids))), sid) == 4
    assert conn.execute("select count(*) from videos where requested_by is null").fetchone()[0] == 4
    assert skipped(conn, sid) == 0


def test_user_limit_overrides_default(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "1")
    uid, sid = owner_source(conn)
    set_limit(conn, uid, 3)
    ids = [vid(i) for i in range(5)]
    assert sync_source(conn, make_deps(lister=FakeLister(listing_of(*ids))), sid) == 3
    assert skipped(conn, sid) == 2


def test_user_limit_zero_blocks_new_videos_but_links_shared(conn):
    uid, sid = owner_source(conn)
    set_limit(conn, uid, 0)
    conn.execute("insert into videos (youtube_id, state) values (%s, 'indexed')", (vid(0),))
    deps = make_deps(lister=FakeLister(listing_of(vid(0), vid(1))))
    assert sync_source(conn, deps, sid) == 0
    assert conn.execute("select count(*) from source_videos").fetchone()[0] == 1
    assert conn.execute("select count(*) from videos").fetchone()[0] == 1
    assert skipped(conn, sid) == 1


def test_null_user_limit_uses_default(conn, monkeypatch):
    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "1")
    uid, sid = owner_source(conn)
    set_limit(conn, uid, None)
    sync_source(conn, make_deps(lister=FakeLister(listing_of(vid(0), vid(1)))), sid)
    assert requested_by_count(conn, uid) == 1


def test_single_video_source_respects_cap(conn):
    uid, sid = owner_source(conn, kind="video", ref=vid(9))
    set_limit(conn, uid, 0)
    assert sync_source(conn, make_deps(), sid) == 0
    assert conn.execute("select count(*) from videos").fetchone()[0] == 0
    assert skipped(conn, sid) == 1


def test_concurrent_syncs_of_one_owner_never_exceed_limit(conn, db_url, monkeypatch):
    import threading

    from tubelore_core.db import connect

    monkeypatch.setenv("MAX_VIDEOS_PER_USER", "3")
    uid, s1 = owner_source(conn, ref="@a")
    ws2 = create_workspace(conn, "Second", uid)
    s2 = add_source(conn, ws2, SourceRef("channel", "@b"))
    lists = {s1: [vid(i) for i in range(0, 4)], s2: [vid(i) for i in range(10, 14)]}
    errors = []

    def run(sid):
        try:
            with connect(db_url) as c:
                sync_source(c, make_deps(lister=FakeLister(listing_of(*lists[sid]))), sid)
        except Exception as e:  # pragma: no cover - surfaced below
            errors.append(e)

    threads = [threading.Thread(target=run, args=(s,)) for s in (s1, s2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert requested_by_count(conn, uid) == 3
    assert skipped(conn, s1) + skipped(conn, s2) == 5
