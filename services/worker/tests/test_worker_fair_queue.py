from tubelore_core import queue
from tubelore_worker.pipeline import INGEST_VIDEO, SYNC_SOURCE
from tubelore_worker.runner import claim_next


def _source(conn, ws, ref):
    return conn.execute(
        "insert into sources (workspace_id, kind, youtube_ref) values (%s, 'channel', %s) "
        "returning id",
        (ws, ref),
    ).fetchone()[0]


def _video(conn, source_id, yid, state="pending"):
    vid = conn.execute(
        "insert into videos (youtube_id, state) values (%s, %s) returning id", (yid, state)
    ).fetchone()[0]
    conn.execute("insert into source_videos values (%s, %s)", (source_id, vid))
    return vid


def _queue_ingest(conn, vid):
    return queue.enqueue(conn, INGEST_VIDEO, {"video_id": str(vid)})


def test_claims_ingest_jobs_round_robin_by_least_indexed_source(conn):
    ws = conn.execute("insert into workspaces (name) values ('w') returning id").fetchone()[0]
    big, small = _source(conn, ws, "@big"), _source(conn, ws, "@small")
    _video(conn, big, "bigdone0001", state="indexed")
    big_jobs = [_queue_ingest(conn, _video(conn, big, f"big{i:08d}")) for i in range(3)]
    small_jobs = [_queue_ingest(conn, _video(conn, small, f"sml{i:08d}")) for i in range(2)]

    order = []
    for _ in range(5):
        job = claim_next(conn, [INGEST_VIDEO, SYNC_SOURCE])
        order.append(job.id)
        conn.execute(
            "update videos set state = 'indexed' where id = %s", (job.payload["video_id"],)
        )
        queue.complete(conn, job.id)
    # @small has fewer indexed videos, so it goes first; then they alternate; ties keep FIFO.
    assert order == [small_jobs[0], big_jobs[0], small_jobs[1], big_jobs[1], big_jobs[2]]


def test_sync_jobs_are_claimed_before_ingest_jobs(conn):
    ws = conn.execute("insert into workspaces (name) values ('w') returning id").fetchone()[0]
    src = _source(conn, ws, "@a")
    ingest = _queue_ingest(conn, _video(conn, src, "aaa00000001"))
    sync = queue.enqueue(conn, SYNC_SOURCE, {"source_id": str(src)})
    assert claim_next(conn, [INGEST_VIDEO, SYNC_SOURCE]).id == sync
    assert claim_next(conn, [INGEST_VIDEO, SYNC_SOURCE]).id == ingest
    assert claim_next(conn, [INGEST_VIDEO, SYNC_SOURCE]) is None


def test_fair_claim_respects_kinds_filter_and_run_after(conn):
    ws = conn.execute("insert into workspaces (name) values ('w') returning id").fetchone()[0]
    src = _source(conn, ws, "@a")
    jid = _queue_ingest(conn, _video(conn, src, "aaa00000001"))
    conn.execute("update jobs set run_after = now() + interval '1 hour' where id = %s", (jid,))
    assert claim_next(conn, [INGEST_VIDEO]) is None
    conn.execute("update jobs set run_after = now() where id = %s", (jid,))
    assert claim_next(conn, [SYNC_SOURCE]) is None
    job = claim_next(conn, [INGEST_VIDEO])
    assert job.id == jid and job.attempts == 1
