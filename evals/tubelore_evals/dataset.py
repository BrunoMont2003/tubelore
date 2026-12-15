"""Golden set: JSONL, one `GoldenItem` per line."""

import json
from dataclasses import asdict, dataclass, fields
from pathlib import Path

LANGS = ("es", "en")
KINDS = ("synthetic", "manual")


class DatasetError(ValueError):
    pass


@dataclass(frozen=True)
class GoldenItem:
    id: str
    question: str
    question_lang: str
    source_channel: str
    expected_video_id: str
    expected_start_s: float
    expected_end_s: float
    kind: str
    notes: str


_FIELDS = [f.name for f in fields(GoldenItem)]


def _number(value) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _validate(data: dict) -> str | None:
    """Return a problem description, or None when `data` is a valid item."""
    missing = [f for f in _FIELDS if f not in data]
    if missing:
        return f"missing field(s): {', '.join(missing)}"
    extra = [f for f in data if f not in _FIELDS]
    if extra:
        return f"unknown field(s): {', '.join(extra)}"
    for name in ("id", "question", "source_channel", "expected_video_id"):
        if not isinstance(data[name], str) or not data[name].strip():
            return f"{name} must be a non-empty string"
    if data["question_lang"] not in LANGS:
        return f"question_lang must be one of {LANGS}"
    if data["kind"] not in KINDS:
        return f"kind must be one of {KINDS}"
    if not isinstance(data["notes"], str):
        return "notes must be a string"
    for name in ("expected_start_s", "expected_end_s"):
        if not _number(data[name]) or data[name] < 0:
            return f"{name} must be a number >= 0"
    if data["expected_end_s"] < data["expected_start_s"]:
        return "expected_end_s must be >= expected_start_s"
    return None


def load_dataset(path: str | Path) -> list[GoldenItem]:
    items: list[GoldenItem] = []
    seen: set[str] = set()
    with open(path, encoding="utf-8") as f:
        for number, line in enumerate(f, start=1):
            if not line.strip():
                continue
            try:
                data = json.loads(line)
            except json.JSONDecodeError as e:
                raise DatasetError(f"line {number}: invalid JSON ({e.msg})") from e
            if not isinstance(data, dict):
                raise DatasetError(f"line {number}: invalid JSON object")
            problem = _validate(data)
            if problem:
                raise DatasetError(f"line {number}: {problem}")
            if data["id"] in seen:
                raise DatasetError(f"line {number}: duplicate id {data['id']!r}")
            seen.add(data["id"])
            items.append(GoldenItem(**data))
    return items


def dump_dataset(path: str | Path, items: list[GoldenItem]) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        for item in items:
            f.write(json.dumps(asdict(item), ensure_ascii=False) + "\n")
