from typing import Annotated

import typer
from tubelore_core.config import get_settings
from tubelore_core.db import connect
from tubelore_core.embeddings import FastEmbedEmbedder
from tubelore_core.models import VideoState

from tubelore_worker import pipeline, runner
from tubelore_worker.pipeline import Deps, WorkerConfig
from tubelore_worker.sponsorblock import HttpSponsorBlock
from tubelore_worker.youtube import SourceRef, YtDlpCaptionFetcher, YtDlpLister, parse_ref

app = typer.Typer(help="Tubelore ingestion worker.", no_args_is_help=True)
workspace_app = typer.Typer(help="Manage workspaces.", no_args_is_help=True)
source_app = typer.Typer(help="Manage workspace sources.", no_args_is_help=True)
app.add_typer(workspace_app, name="workspace")
app.add_typer(source_app, name="source")


def build_deps() -> Deps:
    settings = get_settings()
    return Deps(
        lister=YtDlpLister(),
        fetcher=YtDlpCaptionFetcher(),
        sponsorblock=HttpSponsorBlock(),
        embedder=FastEmbedEmbedder(settings.embedding_model, settings.embedding_dim),
        config=WorkerConfig(),
    )


def _fail(message: str, code: int = 1) -> typer.Exit:
    typer.echo(f"error: {message}", err=True)
    return typer.Exit(code)


@app.callback()
def main(
    ctx: typer.Context,
    database_url: str = typer.Option(
        None, "--database-url", envvar="DATABASE_URL", help="Postgres URL (default: settings)."
    ),
) -> None:
    """Tubelore ingestion worker."""
    ctx.obj = database_url or get_settings().database_url


@workspace_app.command("create")
def workspace_create(ctx: typer.Context, name: str) -> None:
    """Create a workspace and print its id."""
    with connect(ctx.obj) as conn:
        typer.echo(pipeline.create_workspace(conn, name))


@workspace_app.command("list")
def workspace_list(ctx: typer.Context) -> None:
    """List workspaces as `id<TAB>name`."""
    with connect(ctx.obj) as conn:
        for wid, name in conn.execute("select id, name from workspaces order by created_at, name"):
            typer.echo(f"{wid}\t{name}")


@source_app.command("add")
def source_add(ctx: typer.Context, workspace_id: str, ref: str) -> None:
    """Add a channel (@handle/URL), playlist URL or video URL/id and queue a sync."""
    try:
        source: SourceRef = parse_ref(ref)
    except ValueError as e:
        raise _fail(str(e), 2) from e
    with connect(ctx.obj) as conn:
        try:
            source_id = pipeline.add_source(conn, workspace_id, source)
        except LookupError as e:
            raise _fail(str(e)) from e
    typer.echo(f"{source_id}\t{source.kind}")


@app.command()
def run(
    ctx: typer.Context,
    once: bool = typer.Option(False, "--once", help="Exit when the queue is empty."),
    max_jobs: int = typer.Option(None, "--max-jobs", help="Stop after N jobs."),
    kinds: Annotated[list[str] | None, typer.Option("--kinds", help="Job kinds to claim.")] = None,
) -> None:
    """Run the job loop."""
    deps = build_deps()
    with connect(ctx.obj) as conn:
        n = runner.run_jobs(conn, deps, once=once, max_jobs=max_jobs, kinds=kinds or None)
    typer.echo(f"processed {n} jobs")


@app.command()
def status(ctx: typer.Context, workspace_id: str) -> None:
    """Video counts per state plus chunk count for a workspace."""
    with connect(ctx.obj) as conn:
        if not conn.execute("select 1 from workspaces where id = %s", (workspace_id,)).fetchone():
            raise _fail(f"workspace not found: {workspace_id}")
        counts = dict(
            conn.execute(
                """
                select v.state, count(distinct v.id) from videos v
                join source_videos sv on sv.video_id = v.id
                join sources s on s.id = sv.source_id
                where s.workspace_id = %s group by v.state
                """,
                (workspace_id,),
            ).fetchall()
        )
        chunks = conn.execute(
            """
            select count(*) from chunks c where c.video_id in (
              select sv.video_id from source_videos sv join sources s on s.id = sv.source_id
              where s.workspace_id = %s)
            """,
            (workspace_id,),
        ).fetchone()[0]
    for state in VideoState:
        typer.echo(f"{state.value}\t{counts.get(state.value, 0)}")
    typer.echo(f"chunks\t{chunks}")
