import os

import psycopg
import pytest
from tubelore_core.db import connect

TABLES = "app_meta, jobs, chunks, source_videos, videos, sources, workspaces"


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
