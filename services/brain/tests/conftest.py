import json
import os
import uuid

import psycopg
import pytest
from tubelore_core.db import connect
from tubelore_core.embeddings import FakeEmbedder


@pytest.fixture(scope="session")
def db_url() -> str:
    url = os.environ.get("DATABASE_URL_TEST")
    if not url:
        pytest.skip("DATABASE_URL_TEST not set")
    try:
        with psycopg.connect(url, connect_timeout=3) as c:
            c.execute("select 1 from chunks limit 1")
    except psycopg.Error as e:
        pytest.skip(f"test database unavailable or not migrated: {e}")
    return url


@pytest.fixture
def conn(db_url):
    with connect(db_url) as c:
        yield c


@pytest.fixture
def embedder():
    return FakeEmbedder()


def seg(start: float, text: str) -> dict:
    return {"start": start, "end": start + 4.0, "text": text}


@pytest.fixture
def seed(conn, embedder):
    """Factory: seed(videos) -> workspace_id. Rows are unique per call and removed on teardown
    (no truncate, so parallel suites sharing the test DB are not disturbed)."""
    workspaces: list[str] = []
    videos: list[str] = []

    def _seed(videos_spec: list[dict]) -> str:
        ws = conn.execute(
            "insert into workspaces (name) values ('brain-test') returning id"
        ).fetchone()[0]
        workspaces.append(ws)
        src = conn.execute(
            "insert into sources (workspace_id, kind, youtube_ref) values (%s, 'channel', %s)"
            " returning id",
            (ws, uuid.uuid4().hex),
        ).fetchone()[0]
        for spec in videos_spec:
            vid = conn.execute(
                "insert into videos (youtube_id, title, language, state)"
                " values (%s, %s, %s, 'indexed') returning id",
                (spec["youtube_id"], spec.get("title", "T"), spec["language"]),
            ).fetchone()[0]
            videos.append(vid)
            conn.execute("insert into source_videos values (%s, %s)", (src, vid))
            texts = [" ".join(s["text"] for s in segs) for segs in spec["chunks"]]
            for ord_, (segs, text, emb) in enumerate(
                zip(spec["chunks"], texts, embedder.embed_documents(texts), strict=True)
            ):
                conn.execute(
                    "insert into chunks (video_id, ord, start_s, end_s, text, segments,"
                    " language, embedding) values (%s, %s, %s, %s, %s, %s, %s, %s::vector)",
                    (
                        vid,
                        ord_,
                        segs[0]["start"],
                        segs[-1]["end"],
                        text,
                        json.dumps(segs),
                        spec["language"],
                        emb,
                    ),
                )
        return str(ws)

    yield _seed
    conn.execute("delete from workspaces where id = any(%s)", (workspaces,))
    conn.execute("delete from videos where id = any(%s)", (videos,))


def uid() -> str:
    return uuid.uuid4().hex[:11]


def pytest_configure(config):
    config.addinivalue_line("markers", "live: calls a real local CLI; needs TUBELORE_LIVE_CLAUDE=1")


def pytest_collection_modifyitems(config, items):
    """`live` tests are deselected unless TUBELORE_LIVE_CLAUDE=1."""
    if os.environ.get("TUBELORE_LIVE_CLAUDE") == "1":
        return
    live = [i for i in items if "live" in i.keywords]
    if live:
        config.hook.pytest_deselected(items=live)
        items[:] = [i for i in items if "live" not in i.keywords]
