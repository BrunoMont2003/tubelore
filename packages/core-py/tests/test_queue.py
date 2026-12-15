from tubelore_core.db import connect
from tubelore_core.queue import claim, complete, enqueue, fail


def test_enqueue_claim_complete(conn):
    jid = enqueue(conn, "ingest", {"video": "a"})
    job = claim(conn, ["ingest"])
    assert job.id == jid
    assert job.kind == "ingest"
    assert job.payload == {"video": "a"}
    assert job.attempts == 1
    assert claim(conn, ["ingest"]) is None
    complete(conn, jid)
    assert conn.execute("select state from jobs where id=%s", (jid,)).fetchone()[0] == "done"


def test_claim_filters_kind_and_run_after(conn):
    from datetime import UTC, datetime, timedelta

    enqueue(conn, "other", {})
    enqueue(conn, "ingest", {}, run_after=datetime.now(UTC) + timedelta(hours=1))
    assert claim(conn, ["ingest"]) is None
    assert claim(conn, ["other"]).kind == "other"


def test_claim_order_is_fifo(conn):
    a = enqueue(conn, "k", {"n": 1})
    b = enqueue(conn, "k", {"n": 2})
    assert claim(conn, ["k"]).id == a
    assert claim(conn, ["k"]).id == b


def test_fail_requeues_then_fails_permanently(conn):
    jid = enqueue(conn, "k", {})
    claim(conn, ["k"])
    fail(conn, jid, "boom", retry_in_s=0, max_attempts=2)
    state, err = conn.execute("select state, last_error from jobs where id=%s", (jid,)).fetchone()
    assert (state, err) == ("queued", "boom")
    job = claim(conn, ["k"])
    assert job.attempts == 2
    fail(conn, jid, "boom2", retry_in_s=0, max_attempts=2)
    state, err = conn.execute("select state, last_error from jobs where id=%s", (jid,)).fetchone()
    assert (state, err) == ("failed", "boom2")
    assert claim(conn, ["k"]) is None


def test_fail_retry_delay_hides_job(conn):
    jid = enqueue(conn, "k", {})
    claim(conn, ["k"])
    fail(conn, jid, "x", retry_in_s=3600, max_attempts=5)
    assert claim(conn, ["k"]) is None


def test_skip_locked_between_connections(conn, db_url):
    j1 = enqueue(conn, "k", {})
    j2 = enqueue(conn, "k", {})
    with connect(db_url, autocommit=False) as c1, connect(db_url, autocommit=False) as c2:
        first = claim(c1, ["k"])  # row stays locked: c1 transaction still open
        second = claim(c2, ["k"])
        assert first.id == j1
        assert second.id == j2
        assert claim(c2, ["k"]) is None
        c1.rollback()
        c2.rollback()


def test_claim_reclaims_job_whose_worker_died(conn):
    jid = enqueue(conn, "ingest", {"video": "a"})
    assert claim(conn, ["ingest"]).id == jid
    # Simulate a worker that crashed 20 minutes ago while holding the job.
    conn.execute("update jobs set locked_at = now() - interval '20 minutes' where id = %s", (jid,))
    job = claim(conn, ["ingest"], stale_after_s=900)
    assert job.id == jid
    assert job.attempts == 2


def test_claim_does_not_steal_job_still_being_worked(conn):
    jid = enqueue(conn, "ingest", {"video": "a"})
    assert claim(conn, ["ingest"]).id == jid
    conn.execute("update jobs set locked_at = now() - interval '5 minutes' where id = %s", (jid,))
    assert claim(conn, ["ingest"], stale_after_s=900) is None
    assert conn.execute("select attempts from jobs where id=%s", (jid,)).fetchone()[0] == 1
