"""CLI: `python -m tubelore_evals generate|run` (run from the `evals/` directory)."""

from pathlib import Path
from typing import Annotated

import typer
from tubelore_core.config import get_settings
from tubelore_core.db import connect

from tubelore_evals.dataset import dump_dataset, load_dataset
from tubelore_evals.llm import make_completer
from tubelore_evals.report import write_report
from tubelore_evals.runner import run_eval

EVALS_DIR = Path(__file__).resolve().parents[1]

app = typer.Typer(no_args_is_help=True, add_completion=False)


@app.command()
def generate(
    workspace: Annotated[str, typer.Option(help="Workspace id.")],
    dataset: Annotated[str, typer.Option(help="Dataset name: written to datasets/<name>.jsonl.")],
    per_channel: Annotated[int, typer.Option(help="Questions per channel.")] = 50,
    seed: Annotated[int, typer.Option(help="Sampling seed.")] = 0,
    delay: Annotated[float, typer.Option(help="Seconds to wait before each LLM call.")] = 1.0,
    retries: Annotated[int, typer.Option(help="Retries on 429, with exponential backoff.")] = 4,
    model: Annotated[
        str | None, typer.Option(help="LiteLLM id or cli:claude (default: LLM_MODEL).")
    ] = None,
    database_url: Annotated[str | None, typer.Option(help="Default: DATABASE_URL.")] = None,
    channel: Annotated[
        list[str] | None,
        typer.Option(help="Only this channel source ref, e.g. @Tom.Bidgood (repeatable)."),
    ] = None,
) -> None:
    from tubelore_evals.generate import generate_items

    settings = get_settings()
    with connect(database_url or settings.database_url) as conn:
        items = generate_items(
            conn,
            workspace,
            make_completer(settings, model),
            model=model or settings.llm_model,
            per_channel=per_channel,
            seed=seed,
            delay=delay,
            retries=retries,
            channels=channel or None,
        )
    path = EVALS_DIR / "datasets" / f"{dataset}.jsonl"
    dump_dataset(path, items)
    typer.echo(f"wrote {len(items)} items to {path}")


@app.command()
def run(
    workspace: Annotated[str, typer.Option(help="Workspace id.")],
    dataset: Annotated[str, typer.Option(help="Dataset name (datasets/<name>.jsonl).")],
    answers: Annotated[
        bool, typer.Option(help="Also run answers + judge (needs the LLM).")
    ] = False,
    k: Annotated[int, typer.Option(help="Chunks retrieved per question.")] = 8,
    pool: Annotated[int, typer.Option(help="Candidates per ranker before fusion.")] = 30,
    model: Annotated[str | None, typer.Option(help="Answer model (default: LLM_MODEL).")] = None,
    judge_model: Annotated[
        str | None, typer.Option(help="Judge model (default: answer model).")
    ] = None,
    delay: Annotated[float, typer.Option(help="Seconds to wait between answered items.")] = 1.0,
    retries: Annotated[int, typer.Option(help="Judge retries on 429.")] = 4,
    database_url: Annotated[str | None, typer.Option(help="Default: DATABASE_URL.")] = None,
) -> None:
    from tubelore_brain.llm import make_llm_client
    from tubelore_core.embeddings import check_embedding_model, make_embedder

    settings = get_settings()
    items = load_dataset(EVALS_DIR / "datasets" / f"{dataset}.jsonl")
    llm_model = model or settings.llm_model
    extra = {}
    if answers:
        extra = {
            "llm": make_llm_client(settings, llm_model),
            "llm_model": llm_model,
            "judge": make_completer(settings, judge_model or llm_model),
            "judge_model": judge_model or llm_model,
            "delay": delay,
            "retries": retries,
        }
    embedder = make_embedder(settings.embedding_model, settings.embedding_dim)
    with connect(database_url or settings.database_url) as conn:
        check_embedding_model(conn, settings.embedding_model)
        report = run_eval(
            conn,
            embedder,
            workspace,
            items,
            dataset_name=dataset,
            embedding_model=settings.embedding_model,
            k=k,
            pool=pool,
            **extra,
        )
    json_path, md_path = write_report(report, EVALS_DIR / "reports")
    typer.echo(md_path.read_text(encoding="utf-8"))
    typer.echo(f"details: {json_path}\nsummary: {md_path}")


if __name__ == "__main__":
    app()
