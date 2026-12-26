from datetime import UTC, datetime
from typing import Annotated

import typer
from tubelore_core.config import get_settings
from tubelore_core.db import connect
from tubelore_core.embeddings import (
    EmbeddingModelMismatch,
    check_embedding_model,
    make_embedder,
    record_embedding_model,
)
from tubelore_core.models import VideoState

from tubelore_worker import chain, pipeline, runner
from tubelore_worker.pipeline import Deps, WorkerConfig
from tubelore_worker.sponsorblock import HttpSponsorBlock
from tubelore_worker.transcripts import HttpOEmbed, make_transcript_provider
from tubelore_worker.youtube import SourceRef, YtDlpCaptionFetcher, YtDlpLister, parse_ref

app = typer.Typer(help="Tubelore ingestion worker.", no_args_is_help=True)
workspace_app = typer.Typer(help="Manage workspaces.", no_args_is_help=True)
source_app = typer.Typer(help="Manage workspace sources.", no_args_is_help=True)
invite_app = typer.Typer(
    help="Manage the sign-up allowlist (only invited emails can sign in).", no_args_is_help=True
)
quota_app = typer.Typer(help="Show and set per-user limits.", no_args_is_help=True)
app.add_typer(workspace_app, name="workspace")
app.add_typer(quota_app, name="quota")
app.add_typer(invite_app, name="invite")
app.add_typer(source_app, name="source")


def build_deps() -> Deps:
    settings = get_settings()
    deps = Deps(
        lister=YtDlpLister(),
        fetcher=YtDlpCaptionFetcher(),
        sponsorblock=HttpSponsorBlock(),
        embedder=make_embedder(settings.embedding_model, settings.embedding_dim),
        config=WorkerConfig(transcript_monthly_limit=pipeline.transcript_monthly_limit()),
        oembed=HttpOEmbed(),
    )
    deps.transcripts = make_transcript_provider(
        settings.transcript_provider,
        settings.supadata_api_key.get_secret_value(),
        deps.fetcher,
        deps.polite_sleep,
        fetchtranscript_api_key=settings.fetchtranscript_api_key.get_secret_value(),
    )
    return deps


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


def _email(raw: str) -> str:
    try:
        return pipeline.normalize_email(raw)
    except ValueError as e:
        raise _fail(str(e), 2) from e


@workspace_app.command("create")
def workspace_create(
    ctx: typer.Context,
    name: str,
    owner: str = typer.Option(
        None, "--owner", help="Email of the owner (must have signed in once)."
    ),
) -> None:
    """Create a workspace and print its id."""
    owner_email = _email(owner) if owner is not None else None
    with connect(ctx.obj) as conn:
        try:
            owner_id = pipeline.user_id_for_email(conn, owner_email) if owner_email else None
        except LookupError as e:
            raise _fail(str(e)) from e
        typer.echo(pipeline.create_workspace(conn, name, owner_id))


@workspace_app.command("assign")
def workspace_assign(ctx: typer.Context, workspace_id: str, email: str) -> None:
    """Make the user with EMAIL the owner of a workspace (the user must have signed in once)."""
    address = _email(email)
    with connect(ctx.obj) as conn:
        try:
            pipeline.assign_workspace(conn, workspace_id, address)
        except LookupError as e:
            raise _fail(str(e)) from e
    typer.echo(f"assigned {workspace_id} to {address}")


@invite_app.command("add")
def invite_add(ctx: typer.Context, email: str) -> None:
    """Allow EMAIL to sign in (trimmed and lowercased; adding twice is harmless)."""
    address = _email(email)
    with connect(ctx.obj) as conn:
        pipeline.add_invite(conn, address)
    typer.echo(f"invited {address}")


@invite_app.command("remove")
def invite_remove(ctx: typer.Context, email: str) -> None:
    """Remove EMAIL from the allowlist. An existing user is not deleted and keeps access."""
    address = _email(email)
    with connect(ctx.obj) as conn:
        removed = pipeline.remove_invite(conn, address)
    typer.echo(f"removed invite {address}" if removed else f"no invite for {address}")


@invite_app.command("list")
def invite_list(ctx: typer.Context) -> None:
    """List invited emails, one per line."""
    with connect(ctx.obj) as conn:
        for email in pipeline.list_invites(conn):
            typer.echo(email)


def _limit_text(value: int) -> str:
    return "unlimited" if value == pipeline.UNLIMITED else str(value)


@quota_app.command("show")
def quota_show(ctx: typer.Context, email: str) -> None:
    """Show EMAIL's questions used today (UTC) / daily limit and videos used / video limit."""
    address = _email(email)
    with connect(ctx.obj) as conn:
        try:
            (asked, daily), (videos, max_videos) = pipeline.quota_report(conn, address)
        except LookupError as e:
            raise _fail(str(e)) from e
    typer.echo(f"questions today\t{asked} / {_limit_text(daily)}")
    typer.echo(f"videos\t{videos} / {_limit_text(max_videos)}")


@quota_app.command("set")
def quota_set(
    ctx: typer.Context,
    email: str,
    messages: str = typer.Option(
        None,
        "--messages",
        help="Questions per day: a number, or 'default' to use DAILY_MESSAGE_LIMIT (20).",
    ),
    videos: str = typer.Option(
        None,
        "--videos",
        help=(
            "Videos the user may request: a number, 'default' to use MAX_VIDEOS_PER_USER (300), "
            "or 'unlimited' (stores 2147483647). Videos already indexed for anyone are free."
        ),
    ),
) -> None:
    """Set EMAIL's limits; an option you leave out keeps its current value."""
    address = _email(email)
    try:
        new_messages = (pipeline.parse_messages_limit(messages),) if messages is not None else None
        new_videos = (pipeline.parse_videos_limit(videos),) if videos is not None else None
    except ValueError as e:
        raise _fail(str(e), 2) from e
    if new_messages is None and new_videos is None:
        raise _fail("nothing to set: pass --messages and/or --videos", 2)
    with connect(ctx.obj) as conn:
        try:
            daily, max_videos = pipeline.set_quota(conn, address, new_messages, new_videos)
        except LookupError as e:
            raise _fail(str(e)) from e
    daily_text = "default" if daily is None else _limit_text(daily)
    videos_text = "default" if max_videos is None else _limit_text(max_videos)
    typer.echo(f"{address}\tquestions/day {daily_text}\tvideos {videos_text}")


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
    delay: float = typer.Option(
        5.0, "--delay", min=0, help="Seconds between YouTube requests (+/-30% jitter)."
    ),
    max_cooldowns: int = typer.Option(
        None, "--max-cooldowns", min=0, help="Give up after N rate-limit cooldowns."
    ),
    cooldown: float = typer.Option(600.0, "--cooldown", min=0, help="First 429 cooldown (s)."),
    cooldown_factor: float = typer.Option(2.0, "--cooldown-factor", min=1, help="Growth per 429."),
    cooldown_cap: float = typer.Option(7200.0, "--cooldown-cap", min=0, help="Max cooldown (s)."),
    concurrency: int = typer.Option(
        None,
        "--concurrency",
        min=1,
        envvar="INGEST_CONCURRENCY",
        help="Videos ingested at once with API transcript providers (default 4). "
        "Ignored with ytdlp, which stays sequential with its delay.",
    ),
) -> None:
    """Run the job loop, queueing due source syncs on start and every SYNC_CHECK_SECONDS.

    With --once it only processes what is already queued and never schedules syncs.
    """
    try:
        sync_interval = pipeline.sync_interval_hours()
        sync_check = pipeline.sync_check_seconds()
        deps = build_deps()
    except ValueError as e:
        raise _fail(str(e)) from e
    deps.config.request_delay_s = delay
    deps.config.cooldown_start_s = cooldown
    deps.config.cooldown_factor = cooldown_factor
    deps.config.cooldown_cap_s = cooldown_cap
    if hasattr(deps.transcripts, "set_cooldown"):
        deps.transcripts.set_cooldown(cooldown, cooldown_factor, cooldown_cap)
    api_provider = not getattr(deps.transcripts, "needs_info", True)
    workers = (concurrency or pipeline.DEFAULT_INGEST_CONCURRENCY) if api_provider else 1
    with connect(ctx.obj) as conn:
        try:  # never write vectors from a different model next to the stored ones
            check_embedding_model(conn, get_settings().embedding_model)
        except EmbeddingModelMismatch as e:
            raise _fail(str(e)) from None
        try:
            n = runner.run_jobs(
                conn,
                deps,
                once=once,
                max_jobs=max_jobs,
                kinds=kinds or None,
                max_cooldowns=max_cooldowns,
                sync_check_s=None if once else sync_check,
                sync_interval_h=sync_interval,
                concurrency=workers,
                connect_factory=lambda: connect(ctx.obj),
            )
        except runner.MaxCooldownsReached as e:
            typer.echo(f"processed {e.processed} jobs")
            typer.echo(
                f"giving up after {e.cooldowns} cooldown(s): YouTube is still rate limiting "
                "(429). Jobs stay queued; run again later."
            )
            return
    typer.echo(f"processed {n} jobs")


@app.command()
def budget(ctx: typer.Context) -> None:
    """Show transcripts used this UTC month against each limit (per provider with
    TRANSCRIPT_PROVIDER=chain, else supadata / TRANSCRIPT_MONTHLY_LIMIT), paused videos and
    the owner's LLM spend this month / OWNER_LLM_MONTHLY_USD."""
    settings = get_settings()
    try:
        limit = pipeline.transcript_monthly_limit()
        chain_limits = chain.chain_limits() if settings.transcript_provider == "chain" else None
    except ValueError as e:
        raise _fail(str(e)) from e
    with connect(ctx.obj) as conn:
        now = datetime.now(UTC)
        if chain_limits is None:
            usage = [
                ("transcripts this month", pipeline.transcripts_used(conn, "supadata", now), limit)
            ]
        else:
            usage = [
                (f"transcripts {label}", pipeline.transcripts_used(conn, key, now), cap)
                for key, label, cap in chain.slot_limits(chain_limits)
            ]
        paused = pipeline.paused_videos(conn)
        month = datetime.now(UTC).date().replace(day=1)
        row = conn.execute("select usd from llm_spend where month = %s", (month,)).fetchone()
    spend = row[0] if row else 0
    for label, used, cap in usage:
        typer.echo(f"{label}\t{used} / {cap}")
    typer.echo(f"paused videos\t{paused}")
    typer.echo(f"llm spend this month\t${spend:.2f} / ${settings.owner_llm_monthly_usd:g}")


@app.command()
def reindex(
    ctx: typer.Context,
    batch: int = typer.Option(256, "--batch", min=1, help="Chunks embedded per request."),
) -> None:
    """Re-embed every stored chunk with EMBEDDING_MODEL (no YouTube requests)."""
    deps = build_deps()
    model = get_settings().embedding_model
    with connect(ctx.obj) as conn:
        # Marks the index as mid-migration: if this stops halfway, run/brain keep refusing
        # until a reindex completes.
        record_embedding_model(conn, f"reindexing:{model}")
        total = 0
        last_id = None
        while True:
            rows = conn.execute(
                "select id, text from chunks where %s::uuid is null or id > %s::uuid "
                "order by id limit %s",
                (last_id, last_id, batch),
            ).fetchall()
            if not rows:
                break
            vectors = deps.embedder.embed_documents([text for _, text in rows])
            with conn.transaction():
                for (chunk_id, _), vector in zip(rows, vectors, strict=True):
                    conn.execute(
                        "update chunks set embedding = %s::vector where id = %s",
                        (vector, chunk_id),
                    )
            total += len(rows)
            last_id = rows[-1][0]
            typer.echo(f"reindexed {total} chunks...", err=True)
        record_embedding_model(conn, model)
    typer.echo(f"reindexed {total} chunks with {model}")


@app.command()
def retry(
    ctx: typer.Context,
    workspace_id: str,
    only_rate_limited: bool = typer.Option(
        False, "--only-rate-limited", help="Only jobs whose last error is a 429."
    ),
) -> None:
    """Requeue the workspace's failed ingest jobs (videos back to pending)."""
    with connect(ctx.obj) as conn:
        try:
            n = pipeline.retry_failed(conn, workspace_id, only_rate_limited)
        except LookupError as e:
            raise _fail(str(e)) from e
    typer.echo(f"requeued {n} jobs")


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
