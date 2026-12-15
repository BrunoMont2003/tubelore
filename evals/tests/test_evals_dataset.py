import json

import pytest
from tubelore_evals.dataset import DatasetError, GoldenItem, dump_dataset, load_dataset


def item(**over):
    base = {
        "id": "a-001",
        "question": "¿Qué dice sobre el stop loss?",
        "question_lang": "es",
        "source_channel": "@JMZunzu",
        "expected_video_id": "abc123",
        "expected_start_s": 10.0,
        "expected_end_s": 70.5,
        "kind": "synthetic",
        "notes": "",
    }
    return GoldenItem(**{**base, **over})


def test_round_trip_preserves_items_and_unicode(tmp_path):
    path = tmp_path / "d.jsonl"
    items = [item(), item(id="a-002", question_lang="en", kind="manual", notes="hand written")]
    dump_dataset(path, items)
    assert load_dataset(path) == items
    assert "¿Qué" in path.read_text(encoding="utf-8")  # not escaped
    assert len(path.read_text().splitlines()) == 2


def test_load_skips_blank_lines(tmp_path):
    path = tmp_path / "d.jsonl"
    line = json.dumps(item().__dict__)
    path.write_text(f"\n{line}\n\n", encoding="utf-8")
    assert load_dataset(path) == [item()]


@pytest.mark.parametrize(
    ("override", "message"),
    [
        ({"question": ""}, "question"),
        ({"question_lang": "fr"}, "question_lang"),
        ({"kind": "auto"}, "kind"),
        ({"expected_video_id": ""}, "expected_video_id"),
        ({"expected_start_s": 90, "expected_end_s": 10}, "expected_end_s"),
        ({"expected_start_s": "x"}, "expected_start_s"),
    ],
)
def test_invalid_item_names_line_and_field(tmp_path, override, message):
    path = tmp_path / "d.jsonl"
    good = json.dumps(item().__dict__)
    bad = json.dumps({**item().__dict__, **override})
    path.write_text(f"{good}\n{bad}\n", encoding="utf-8")
    with pytest.raises(DatasetError, match=rf"line 2.*{message}"):
        load_dataset(path)


def test_missing_and_unknown_fields_rejected(tmp_path):
    path = tmp_path / "d.jsonl"
    data = item().__dict__.copy()
    del data["notes"]
    path.write_text(json.dumps(data) + "\n", encoding="utf-8")
    with pytest.raises(DatasetError, match=r"line 1.*notes"):
        load_dataset(path)
    path.write_text(json.dumps({**item().__dict__, "extra": 1}) + "\n", encoding="utf-8")
    with pytest.raises(DatasetError, match=r"line 1.*extra"):
        load_dataset(path)


def test_invalid_json_and_duplicate_ids(tmp_path):
    path = tmp_path / "d.jsonl"
    path.write_text("{not json\n", encoding="utf-8")
    with pytest.raises(DatasetError, match=r"line 1.*JSON"):
        load_dataset(path)
    line = json.dumps(item().__dict__)
    path.write_text(f"{line}\n{line}\n", encoding="utf-8")
    with pytest.raises(DatasetError, match=r"line 2.*duplicate id"):
        load_dataset(path)
