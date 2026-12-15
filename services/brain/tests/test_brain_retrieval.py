from conftest import seg, uid
from tubelore_brain.retrieval import hybrid_search, rrf_scores


def test_rrf_fusion_math():
    scores = rrf_scores([["a", "b", "c"], ["b", "d"]], k=60)
    assert scores["a"] == 1 / 61
    assert scores["b"] == 1 / 62 + 1 / 61
    assert scores["d"] == 1 / 62
    assert scores["c"] == 1 / 63
    assert max(scores, key=scores.get) == "b"


def test_rrf_ignores_duplicate_ids_within_a_list():
    assert rrf_scores([["a", "a"]])["a"] == 1 / 61


def _video(texts, language="es"):
    return {
        "youtube_id": uid(),
        "title": "Vid",
        "language": language,
        "chunks": [[seg(0.0, t)] for t in texts],
    }


def test_workspace_isolation(conn, embedder, seed):
    mine = _video(["el gato duerme en el sofá"])
    other = _video(["el gato duerme en el sofá"])
    ws_mine = seed([mine])
    seed([other])
    hits = hybrid_search(conn, embedder, ws_mine, "el gato duerme en el sofá")
    assert [h.video_youtube_id for h in hits] == [mine["youtube_id"]]


def test_keyword_leg_matches_spanish_stemming(conn, embedder, seed):
    video = _video(["Los gatos corrían por los tejados", "Una receta de tortilla de patatas"])
    ws = seed([video])
    hits = hybrid_search(conn, embedder, ws, "corriendo gato")
    top = next(h for h in hits if "gatos" in h.text)
    assert top.keyword_rank == 1
    other = next(h for h in hits if "tortilla" in h.text)
    assert other.keyword_rank is None


def test_keyword_leg_matches_english(conn, embedder, seed):
    video = _video(["The runners were running quickly", "A recipe for apple pie"], "en")
    ws = seed([video])
    hits = hybrid_search(conn, embedder, ws, "run")
    assert next(h for h in hits if "runners" in h.text).keyword_rank == 1


def test_result_shape_fusion_and_k(conn, embedder, seed):
    texts = [f"chunk number {i} about topic{i}" for i in range(5)]
    video = _video(texts, "en")
    ws = seed([video])
    hits = hybrid_search(conn, embedder, ws, texts[2], k=3)
    assert len(hits) == 3
    best = hits[0]
    assert best.text == texts[2]
    assert best.vector_rank == 1
    assert best.score >= hits[1].score >= hits[2].score
    assert best.video_youtube_id == video["youtube_id"]
    assert best.title == "Vid"
    assert best.segments == [seg(0.0, texts[2])]
    assert best.start_s == 0.0
    assert len({h.id for h in hits}) == 3


def test_empty_workspace_returns_nothing(conn, embedder, seed):
    ws = seed([])
    assert hybrid_search(conn, embedder, ws, "anything") == []
