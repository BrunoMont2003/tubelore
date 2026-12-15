from fastapi import FastAPI

app = FastAPI(title="tubelore-brain")


@app.get("/healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok"}
