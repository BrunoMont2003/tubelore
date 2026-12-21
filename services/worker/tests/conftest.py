import os

import psycopg
import pytest
from tubelore_core.db import connect

TABLES = (
    "jobs, chunks, source_videos, videos, sources, workspaces, users, invites, "
    "daily_usage, api_keys, user_limits, transcript_usage, llm_spend, llm_paid_answers"
)


def pytest_configure(config):
    config.addinivalue_line("markers", "live: hits YouTube; run with TUBELORE_LIVE=1")


def pytest_collection_modifyitems(config, items):
    if os.environ.get("TUBELORE_LIVE") == "1":
        return
    live = [i for i in items if i.get_closest_marker("live")]
    if live:
        config.hook.pytest_deselected(items=live)
        items[:] = [i for i in items if i not in live]


@pytest.fixture(scope="session")
def db_url() -> str:
    url = os.environ.get("DATABASE_URL_TEST")
    if not url:
        pytest.skip("DATABASE_URL_TEST not set")
    try:
        with psycopg.connect(url, connect_timeout=3) as c:
            c.execute("select 1 from jobs limit 1")
    except psycopg.Error as e:
        pytest.skip(f"test database unavailable or not migrated: {e}")
    return url


@pytest.fixture
def conn(db_url):
    with connect(db_url) as c:
        c.execute(f"truncate {TABLES} restart identity cascade")
        yield c
        c.execute(f"truncate {TABLES} restart identity cascade")
