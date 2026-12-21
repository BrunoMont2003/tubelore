"""OwnerBudget: atomic monthly reservation and per-user daily slots against the real database."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime

import pytest
from tubelore_brain.router import OwnerBudget
from tubelore_core.db import make_pool

MONTH = date(2031, 5, 1)
NOW = datetime(2031, 5, 17, 23, 59, tzinfo=UTC)
LATER = datetime(2031, 5, 18, 0, 1, tzinfo=UTC)


@pytest.fixture
def pool(db_url):
    p = make_pool(db_url, min_size=1, max_size=12)
    yield p
    p.close()


@pytest.fixture
def users(conn):
    ids = []

    def make():
        ids.append(
            conn.execute(
                "insert into users (name, email) values ('b', %s || '@x.test') returning id",
                (f"budget-{len(ids)}-{datetime.now().timestamp()}",),
            ).fetchone()[0]
        )
        return str(ids[-1])

    yield make
    conn.execute("delete from users where id = any(%s)", (ids,))
    conn.execute("delete from llm_spend where month = %s", (MONTH,))


@pytest.fixture
def budget(pool, users):
    return OwnerBudget(pool, now=lambda: NOW)


def spent(conn):
    row = conn.execute("select usd from llm_spend where month = %s", (MONTH,)).fetchone()
    return float(row[0]) if row else 0.0


def test_reserve_adds_the_estimate_and_returns_the_month(budget, conn):
    assert budget.reserve_sync(0.25, 1.0) == MONTH
    assert budget.reserve_sync(0.5, 1.0) == MONTH
    assert spent(conn) == pytest.approx(0.75)
    assert budget.spent_sync() == pytest.approx(0.75)


def test_reserve_refuses_what_does_not_fit_and_changes_nothing(budget, conn):
    assert budget.reserve_sync(0.9, 1.0)
    assert budget.reserve_sync(0.2, 1.0) is None
    assert spent(conn) == pytest.approx(0.9)
    assert budget.reserve_sync(0.1, 1.0)  # exactly the limit still fits
    assert spent(conn) == pytest.approx(1.0)


def test_first_reservation_over_the_limit_creates_no_row(budget, conn):
    assert budget.reserve_sync(2.0, 1.0) is None
    assert (
        conn.execute("select count(*) from llm_spend where month = %s", (MONTH,)).fetchone()[0] == 0
    )


def test_limit_zero_never_reserves(budget, conn):
    assert budget.reserve_sync(0.000001, 0) is None
    assert spent(conn) == 0


def test_spent_is_zero_without_a_row(budget):
    assert budget.spent_sync() == 0


def test_adjust_adds_actual_minus_estimate_and_may_pass_the_limit(budget, conn):
    month = budget.reserve_sync(0.9, 1.0)
    budget.adjust_sync(month, 0.3)  # actual cost above the estimate
    assert spent(conn) == pytest.approx(1.2)
    budget.adjust_sync(month, -0.5)
    assert spent(conn) == pytest.approx(0.7)


def test_concurrent_reservations_never_exceed_the_limit(budget, conn):
    # 20 parallel reservations of 0.14 against a 1.0 limit: exactly 7 fit.
    with ThreadPoolExecutor(20) as ex:
        results = list(ex.map(lambda _: budget.reserve_sync(0.14, 1.0), range(20)))
    assert sum(r is not None for r in results) == 7
    assert spent(conn) == pytest.approx(0.98)
    assert spent(conn) <= 1.0


def test_sixty_parallel_small_reservations_stop_at_the_limit(budget, conn):
    # limit 0.01 fits floor(0.01 / 0.0007) = 14 reservations, total 0.0098
    with ThreadPoolExecutor(12) as ex:
        results = list(ex.map(lambda _: budget.reserve_sync(0.0007, 0.01), range(60)))
    assert sum(r is not None for r in results) == 14
    assert spent(conn) == pytest.approx(0.0098)
    assert spent(conn) <= 0.01


def test_concurrent_first_reservations_create_one_row(budget, conn):
    with ThreadPoolExecutor(12) as ex:
        results = list(ex.map(lambda _: budget.reserve_sync(0.3, 1.0), range(12)))
    assert sum(r is not None for r in results) == 3
    assert (
        conn.execute("select count(*) from llm_spend where month = %s", (MONTH,)).fetchone()[0] == 1
    )


def test_slots_stop_at_the_cap_and_report_it(budget, users, conn):
    u = users()
    assert budget.reserve_slot_sync(u, 2) == date(2031, 5, 17)
    assert budget.reserve_slot_sync(u, 2)
    assert budget.slot_open_sync(u, 2) is False
    assert budget.reserve_slot_sync(u, 2) is None
    assert (
        conn.execute("select answers from llm_paid_answers where user_id = %s", (u,)).fetchone()[0]
        == 2
    )


def test_slot_open_does_not_reserve(budget, users, conn):
    u = users()
    assert budget.slot_open_sync(u, 1) is True
    rows = conn.execute("select count(*) from llm_paid_answers where user_id = %s", (u,))
    assert rows.fetchone()[0] == 0


def test_cap_zero_slot_never_opens_in_the_database(budget, users):
    # the router skips slots for cap 0; the store itself never hands one out
    assert budget.reserve_slot_sync(users(), 0) is None


def test_slots_are_per_user_and_per_utc_day(pool, users):
    u1, u2 = users(), users()
    today = OwnerBudget(pool, now=lambda: NOW)
    tomorrow = OwnerBudget(pool, now=lambda: LATER)
    assert today.reserve_slot_sync(u1, 1)
    assert today.reserve_slot_sync(u1, 1) is None
    assert today.reserve_slot_sync(u2, 1)
    assert tomorrow.reserve_slot_sync(u1, 1) == date(2031, 5, 18)


def test_release_slot_gives_it_back_and_never_goes_negative(budget, users, conn):
    u = users()
    day = budget.reserve_slot_sync(u, 1)
    budget.release_slot_sync(u, day)
    assert budget.reserve_slot_sync(u, 1)
    budget.release_slot_sync(u, day)
    budget.release_slot_sync(u, day)
    assert (
        conn.execute("select answers from llm_paid_answers where user_id = %s", (u,)).fetchone()[0]
        == 0
    )


def test_concurrent_slots_never_exceed_the_cap(budget, users, conn):
    u = users()
    with ThreadPoolExecutor(12) as ex:
        results = list(ex.map(lambda _: budget.reserve_slot_sync(u, 3), range(12)))
    assert sum(r is not None for r in results) == 3
    assert (
        conn.execute("select answers from llm_paid_answers where user_id = %s", (u,)).fetchone()[0]
        == 3
    )


def test_thirty_parallel_slots_stop_at_the_cap(budget, users, conn):
    u = users()
    with ThreadPoolExecutor(12) as ex:
        results = list(ex.map(lambda _: budget.reserve_slot_sync(u, 3), range(30)))
    assert sum(r is not None for r in results) == 3
    assert (
        conn.execute("select answers from llm_paid_answers where user_id = %s", (u,)).fetchone()[0]
        == 3
    )


def test_owner_of_reads_the_workspace_owner(budget, users, conn):
    u = users()
    ws = conn.execute(
        "insert into workspaces (name, owner_id) values ('o', %s) returning id", (u,)
    ).fetchone()[0]
    orphan = conn.execute("insert into workspaces (name) values ('n') returning id").fetchone()[0]
    try:
        assert budget.owner_of_sync(str(ws)) == u
        assert budget.owner_of_sync(str(orphan)) is None
    finally:
        conn.execute("delete from workspaces where id = any(%s)", ([ws, orphan],))


async def test_async_wrappers_run_the_same_statements(budget, users):
    u = users()
    month = await budget.reserve(0.1, 1.0)
    assert month == MONTH
    await budget.adjust(month, -0.05)
    assert await budget.spent_this_month() == pytest.approx(0.05)
    day = await budget.reserve_slot(u, 1)
    assert await budget.slot_open(u, 1) is False
    await budget.release_slot(u, day)
    assert await budget.slot_open(u, 1) is True
    results = await asyncio.gather(*(budget.reserve(0.3, 1.0) for _ in range(6)))
    assert sum(r is not None for r in results) == 3
