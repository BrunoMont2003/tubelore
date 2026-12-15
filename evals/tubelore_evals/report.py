"""Report files: per-item JSON and a markdown summary saved next to it."""

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

GROUPS = (
    ("overall", "overall"),
    ("same_language", "same-language"),
    ("cross_lingual", "cross-lingual"),
)
RETRIEVAL_ROWS = (
    ("hit@1", "hit@1"),
    ("hit@3", "hit@3"),
    ("hit@8", "hit@8"),
    ("chunk_hit@8", "chunk-hit@8"),
    ("mrr", "MRR"),
)
ANSWER_ROWS = (
    ("answer_rate", "answer rate"),
    ("citation_validity", "citation validity"),
    ("citation_hit", "citation hit"),
    ("faithfulness", "faithfulness"),
)


def _fmt(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.3f}"


def render_markdown(report: dict[str, Any]) -> str:
    cfg, metrics = report["config"], report["metrics"]
    lines = [
        f"# Eval: {cfg['dataset']}",
        "",
        f"- date: {cfg.get('date', 'n/a')}",
        f"- workspace: {cfg['workspace_id']}",
        f"- items: {cfg['items']}",
        f"- embedding model: {cfg['embedding_model']}",
        f"- k: {cfg['k']}, pool: {cfg['pool']}",
    ]
    if cfg["answers"]:
        lines += [f"- LLM: {cfg['llm_model']}", f"- judge: {cfg['judge_model']}"]
        lines.append(f"- answer prompt: {cfg.get('prompt_version', 'v0')}")
    lines += ["", "## Retrieval", ""]
    retrieval = metrics["retrieval"]
    lines += [
        "| Metric | " + " | ".join(label for _, label in GROUPS) + " |",
        "| --- | " + " | ".join("---:" for _ in GROUPS) + " |",
        "| n | " + " | ".join(str(retrieval[g]["n"]) for g, _ in GROUPS) + " |",
    ]
    for key, label in RETRIEVAL_ROWS:
        lines.append(
            f"| {label} | " + " | ".join(_fmt(retrieval[g][key]) for g, _ in GROUPS) + " |"
        )
    if "answers" in metrics:
        answers = metrics["answers"]
        lines += ["", "## Answers", "", "| Metric | value |", "| --- | ---: |"]
        lines.append(f"| n | {answers['n']} |")
        for key, label in ANSWER_ROWS:
            lines.append(f"| {label} | {_fmt(answers[key])} |")
        lines.append(f"| judged items | {answers['judged']} |")
        lines.append(f"| errored items (excluded) | {answers.get('errors', 0)} |")
    return "\n".join(lines) + "\n"


def write_report(
    report: dict[str, Any], out_dir: str | Path, *, now: datetime | None = None
) -> tuple[Path, Path]:
    now = now or datetime.now(UTC)
    stamped = {**report, "config": {**report["config"], "date": now.isoformat()}}
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = f"{report['config']['dataset']}-{now.strftime('%Y%m%dT%H%M%SZ')}"
    json_path, md_path = out_dir / f"{stem}.json", out_dir / f"{stem}.md"
    json_path.write_text(json.dumps(stamped, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    md_path.write_text(render_markdown(stamped), encoding="utf-8")
    return json_path, md_path
