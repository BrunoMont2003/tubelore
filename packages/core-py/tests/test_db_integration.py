import json

from tubelore_core.embeddings import FakeEmbedder


def _seed_video(conn, yt="vid1"):
    return conn.execute(
        "insert into videos (youtube_id, title) values (%s, 't') returning id", (yt,)
    ).fetchone()[0]


def _add_chunk(conn, video_id, ord_, text, language, vec):
    return conn.execute(
        """insert into chunks (video_id, ord, start_s, end_s, text, segments, language, embedding)
           values (%s, %s, 0, 10, %s, %s::jsonb, %s, %s) returning id""",
        (video_id, ord_, text, json.dumps([{"start": 0, "end": 10, "text": text}]), language, vec),
    ).fetchone()[0]


def test_full_graph_insert_and_cosine_order(conn):
    emb = FakeEmbedder(dim=768)
    ws = conn.execute("insert into workspaces (name) values ('w') returning id").fetchone()[0]
    src = conn.execute(
        "insert into sources (workspace_id, kind, youtube_ref) "
        "values (%s,'channel','@x') returning id",
        (ws,),
    ).fetchone()[0]
    vid = _seed_video(conn)
    conn.execute("insert into source_videos values (%s, %s)", (src, vid))
    texts = ["gatos y perros", "recetas de cocina", "física cuántica"]
    for i, t in enumerate(texts):
        _add_chunk(conn, vid, i, t, "es", emb.embed_documents([t])[0])

    rows = conn.execute(
        "select text from chunks order by embedding <=> %s::vector limit 3",
        (emb.embed_documents([texts[1]])[0],),
    ).fetchall()
    assert rows[0][0] == texts[1]
    assert len(rows) == 3


def test_spanish_stemming_in_tsv(conn):
    emb = FakeEmbedder(dim=768)
    vid = _seed_video(conn)
    _add_chunk(conn, vid, 0, "estuvimos corriendo por el parque", "es", emb.embed_query("a"))
    n = conn.execute(
        "select count(*) from chunks where tsv @@ websearch_to_tsquery('spanish', 'correr')"
    ).fetchone()[0]
    assert n == 1


def test_english_and_simple_configs(conn):
    emb = FakeEmbedder(dim=768)
    vid = _seed_video(conn)
    _add_chunk(conn, vid, 0, "we were running fast", "en", emb.embed_query("a"))
    _add_chunk(conn, vid, 1, "we were running fast", "fr", emb.embed_query("b"))
    en = conn.execute(
        "select ord from chunks where tsv @@ websearch_to_tsquery('english', 'run')"
    ).fetchall()
    # fr uses 'simple': no stemming, so 'run' misses but the exact word 'running' hits
    assert en == [(0,)]
    q = "select ord from chunks where language = 'fr' and tsv @@ websearch_to_tsquery('simple', %s)"
    assert conn.execute(q, ("run",)).fetchall() == []
    assert conn.execute(q, ("running",)).fetchall() == [(1,)]


def test_rejects_bad_state_and_duplicate_chunk(conn):
    import psycopg
    import pytest

    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute("insert into videos (youtube_id, state) values ('z', 'bogus')")
    assert conn.execute("select count(*) from videos").fetchone()[0] == 0

    emb = FakeEmbedder(dim=768)
    vid = _seed_video(conn)
    _add_chunk(conn, vid, 0, "original", "es", emb.embed_query("a"))
    with pytest.raises(psycopg.errors.UniqueViolation):
        _add_chunk(conn, vid, 0, "duplicate", "es", emb.embed_query("b"))
    assert conn.execute("select text from chunks").fetchall() == [("original",)]
