import typer

app = typer.Typer(help="Tubelore ingestion worker.", no_args_is_help=True)


@app.callback()
def main() -> None:
    """Tubelore ingestion worker."""
