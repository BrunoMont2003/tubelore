"""Checks for the production stack exposure: the tunnel profile, port bindings and Caddy.

These shell out to Docker and cloudflared and skip when they are not available.
"""

import json
import os
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

INFRA = Path(__file__).resolve().parents[1]
DOCKER = shutil.which("docker")
ENV = {
    **os.environ,
    "POSTGRES_PASSWORD": "x",
    "BRAIN_INTERNAL_TOKEN": "x",
    "BETTER_AUTH_SECRET": "x",
    "GOOGLE_CLIENT_ID": "x",
    "GOOGLE_CLIENT_SECRET": "x",
}
for name in ("TUBELORE_HTTP_PORT", "TUBELORE_HTTPS_PORT", "CLOUDFLARE_TUNNEL_TOKEN"):
    ENV.pop(name, None)


def _compose_available() -> bool:
    if DOCKER is None:
        return False
    probe = subprocess.run([DOCKER, "compose", "version"], capture_output=True)
    return probe.returncode == 0


def _daemon_available() -> bool:
    return (
        DOCKER is not None and subprocess.run([DOCKER, "info"], capture_output=True).returncode == 0
    )


needs_compose = pytest.mark.skipif(not _compose_available(), reason="docker compose not installed")


def config(*args: str, env: dict[str, str] = ENV) -> dict:
    out = subprocess.run(
        [
            DOCKER,
            "compose",
            "-f",
            str(INFRA / "compose.prod.yml"),
            *args,
            "config",
            # Interpolates ${VAR} but never reads env files, which CI does not have.
            "--no-env-resolution",
            "--format",
            "json",
        ],
        env=env,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)["services"]


@needs_compose
def test_tunnel_only_with_profile():
    assert "tunnel" not in config()
    services = config("--profile", "tunnel")
    assert "tunnel" in services
    assert not services["tunnel"].get("ports")


@needs_compose
def test_web_publishes_on_all_interfaces_by_default():
    ports = config()["web"]["ports"]
    assert {(p.get("host_ip"), p["published"]) for p in ports} == {(None, "80"), (None, "443")}


@needs_compose
def test_loopback_ports_bind_loopback():
    env = {**ENV, "TUBELORE_HTTP_PORT": "127.0.0.1:8080", "TUBELORE_HTTPS_PORT": "127.0.0.1:8443"}
    ports = config("--profile", "tunnel", env=env)["web"]["ports"]
    assert {(p["host_ip"], p["published"]) for p in ports} == {
        ("127.0.0.1", "8080"),
        ("127.0.0.1", "8443"),
    }


@needs_compose
def test_only_web_publishes_ports():
    published = [name for name, svc in config("--profile", "tunnel").items() if svc.get("ports")]
    assert published == ["web"]


@needs_compose
def test_images_use_registry_and_tag_when_set():
    sha = "sha-" + "ab12cd34" * 5
    env = {**ENV, "TUBELORE_IMAGES": "ghcr.io/brunomont2003/tubelore", "TUBELORE_TAG": sha}
    services = config("--profile", "tunnel", "--profile", "worker", env=env)
    base = "ghcr.io/brunomont2003/tubelore"
    assert services["brain"]["image"] == f"{base}/python:{sha}"
    assert services["worker"]["image"] == f"{base}/python:{sha}"
    assert services["gateway"]["image"] == f"{base}/gateway:{sha}"
    assert services["web"]["image"] == f"{base}/web:{sha}"


@needs_compose
def test_images_default_to_local_and_keep_build():
    services = config("--profile", "worker")
    assert services["brain"]["image"] == "tubelore/python:local"
    assert services["worker"]["image"] == "tubelore/python:local"
    assert services["gateway"]["image"] == "tubelore/gateway:local"
    assert services["web"]["image"] == "tubelore/web:local"
    for name in ("brain", "worker", "gateway", "web"):
        assert "build" in services[name]


@needs_compose
def test_gateway_gets_auth_env_and_web_has_no_basic_auth_env():
    services = config(env={**ENV, "TUBELORE_ORIGIN": "https://t.example.com"})
    gateway = services["gateway"]["environment"]
    assert gateway["BETTER_AUTH_URL"] == "https://t.example.com"
    assert gateway["CORS_ORIGIN"] == "https://t.example.com"
    assert gateway["BETTER_AUTH_SECRET"] == "x"
    assert gateway["GOOGLE_CLIENT_ID"] == "x"
    assert gateway["GOOGLE_CLIENT_SECRET"] == "x"
    assert not {"TUBELORE_USER", "TUBELORE_PASSWORD_HASH"} & set(services["web"]["environment"])


@needs_compose
@pytest.mark.parametrize("name", ["BETTER_AUTH_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"])
def test_auth_env_is_required(name):
    env = {k: v for k, v in ENV.items() if k != name}
    out = subprocess.run(
        [DOCKER, "compose", "-f", str(INFRA / "compose.prod.yml"), "config", "--format", "json"],
        env=env,
        capture_output=True,
        text=True,
    )
    assert out.returncode != 0
    assert f"set {name}" in out.stderr


@needs_compose
def test_basic_auth_vars_are_not_required():
    env = {k: v for k, v in ENV.items() if k not in ("TUBELORE_USER", "TUBELORE_PASSWORD_HASH")}
    assert "web" in config(env=env)


@needs_compose
def test_gateway_gets_quota_and_byok_env():
    env = {**ENV, "BYOK_ENCRYPTION_KEY": "ab" * 32, "DAILY_MESSAGE_LIMIT": "5"}
    gateway = config(env=env)["gateway"]["environment"]
    assert gateway["BYOK_ENCRYPTION_KEY"] == "ab" * 32
    assert gateway["DAILY_MESSAGE_LIMIT"] == "5"


@needs_compose
def test_daily_message_limit_defaults_to_20():
    env = {k: v for k, v in ENV.items() if k != "DAILY_MESSAGE_LIMIT"}
    assert config(env=env)["gateway"]["environment"]["DAILY_MESSAGE_LIMIT"] == "20"


@needs_compose
def test_byok_key_is_optional():
    env = {k: v for k, v in ENV.items() if k != "BYOK_ENCRYPTION_KEY"}
    gateway = config(env=env)["gateway"]["environment"]
    assert gateway.get("BYOK_ENCRYPTION_KEY", "") == ""


TELEGRAM_ENV = {
    "TELEGRAM_BOT_TOKEN": "123:abc",
    "TELEGRAM_BOT_USERNAME": "tubelore_bot",
    "TELEGRAM_WEBHOOK_SECRET": "s3cret_-",
}


@needs_compose
def test_gateway_gets_telegram_env():
    gateway = config(env={**ENV, **TELEGRAM_ENV})["gateway"]["environment"]
    for name, value in TELEGRAM_ENV.items():
        assert gateway[name] == value


@needs_compose
def test_telegram_env_is_optional():
    env = {k: v for k, v in ENV.items() if k not in TELEGRAM_ENV}
    gateway = config(env=env)["gateway"]["environment"]
    for name in TELEGRAM_ENV:
        assert gateway.get(name, "") == ""


@needs_compose
def test_worker_reads_the_env_file_for_video_limit():
    # MAX_VIDEOS_PER_USER is read by the worker from the process environment (the .env file).
    assert config("--profile", "worker")["worker"]["env_file"]


SYNC_ENV = ("TRANSCRIPT_MONTHLY_LIMIT", "SYNC_INTERVAL_HOURS", "SYNC_CHECK_SECONDS")


@needs_compose
def test_worker_stays_behind_the_worker_profile():
    assert "worker" not in config()
    assert "worker" in config("--profile", "worker")


@needs_compose
def test_worker_restarts_and_keeps_command():
    worker = config("--profile", "worker")["worker"]
    assert worker["restart"] == "unless-stopped"
    assert worker["command"] == ["tubelore-worker", "run", "--delay", "5"]


@needs_compose
def test_worker_uses_supadata_with_budget_and_sync_defaults():
    env = {k: v for k, v in ENV.items() if k not in SYNC_ENV}
    worker = config("--profile", "worker", env=env)["worker"]["environment"]
    assert worker["TRANSCRIPT_PROVIDER"] == "supadata"
    assert worker["TRANSCRIPT_MONTHLY_LIMIT"] == "100"
    assert worker["SYNC_INTERVAL_HOURS"] == "24"
    assert worker["SYNC_CHECK_SECONDS"] == "600"


@needs_compose
def test_worker_budget_and_sync_env_can_be_overridden():
    env = {
        **ENV,
        "TRANSCRIPT_MONTHLY_LIMIT": "0",
        "SYNC_INTERVAL_HOURS": "12",
        "SYNC_CHECK_SECONDS": "60",
        "TRANSCRIPT_PROVIDER": "ytdlp",
    }
    worker = config("--profile", "worker", env=env)["worker"]["environment"]
    assert worker["TRANSCRIPT_MONTHLY_LIMIT"] == "0"
    assert worker["SYNC_INTERVAL_HOURS"] == "12"
    assert worker["SYNC_CHECK_SECONDS"] == "60"
    assert worker["TRANSCRIPT_PROVIDER"] == "supadata"


@needs_compose
def test_gateway_gets_sync_interval():
    env = {k: v for k, v in ENV.items() if k != "SYNC_INTERVAL_HOURS"}
    assert config(env=env)["gateway"]["environment"]["SYNC_INTERVAL_HOURS"] == "24"
    gateway = config(env={**ENV, "SYNC_INTERVAL_HOURS": "6"})["gateway"]["environment"]
    assert gateway["SYNC_INTERVAL_HOURS"] == "6"


@needs_compose
def test_brain_does_not_get_worker_env():
    brain = config()["brain"]["environment"]
    assert not set(SYNC_ENV) & set(brain)
    assert "TRANSCRIPT_PROVIDER" not in brain


def test_caddyfile_has_no_basic_auth():
    text = (INFRA / "Caddyfile").read_text()
    assert "basic_auth" not in text
    assert "TUBELORE_USER" not in text and "TUBELORE_PASSWORD_HASH" not in text
    assert "flush_interval -1" in text


def test_caddy_proxies_the_telegram_webhook_to_the_gateway():
    # /v1/telegram/webhook falls under the /v1/* route; no dedicated route is needed.
    text = (INFRA / "Caddyfile").read_text()
    assert "handle /v1/*" in text
    assert "reverse_proxy gateway:" in text


@pytest.mark.skipif(shutil.which("cloudflared") is None, reason="cloudflared not installed")
@pytest.mark.parametrize(
    "url", ["https://tubelore.example.com/v1/workspaces", "https://other.example/x"]
)
def test_ingress_reaches_only_caddy(url):
    out = subprocess.run(
        [
            "cloudflared",
            "tunnel",
            "--config",
            str(INFRA / "cloudflared.yml"),
            "ingress",
            "rule",
            url,
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    assert "service: http://web:80" in out.stdout + out.stderr


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _get(url: str, headers: dict[str, str]):
    """Returns the status and the case-insensitive response headers, never following redirects."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(urllib.request.Request(url, headers=headers), timeout=5) as resp:
            return resp.status, resp.headers
    except urllib.error.HTTPError as err:
        return err.code, err.headers


@pytest.fixture(scope="module")
def caddy_url():
    if not _daemon_available():
        pytest.skip("docker daemon not available")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    name = f"tubelore-caddy-test-{os.getpid()}"
    subprocess.run(
        [
            DOCKER,
            "run",
            "-d",
            "--rm",
            "--name",
            name,
            "-p",
            f"127.0.0.1:{port}:80",
            "-e",
            "TUBELORE_SITE=:80",
            "-v",
            f"{INFRA / 'Caddyfile'}:/etc/caddy/Caddyfile:ro",
            "caddy:2",
        ],
        check=True,
        capture_output=True,
    )
    url = f"http://127.0.0.1:{port}"
    try:
        for _ in range(50):
            try:
                _get(url, {})
                break
            except OSError:
                time.sleep(0.2)
        yield url
    finally:
        subprocess.run([DOCKER, "rm", "-f", name], capture_output=True)


@pytest.mark.parametrize("path", ["/", "/v1/workspaces"])
def test_plain_http_visitor_is_redirected(caddy_url, path):
    status, headers = _get(
        caddy_url + path, {"Host": "tubelore.example.com", "Cf-Visitor": '{"scheme":"http"}'}
    )
    assert status == 308
    assert headers["Location"] == f"https://tubelore.example.com{path}"
    assert "WWW-Authenticate" not in headers


def test_https_visitor_gets_hsts_and_no_basic_auth_challenge(caddy_url):
    # No gateway runs in this container: the proxy answers 502, never Caddy's 401 challenge.
    status, headers = _get(
        caddy_url + "/v1/workspaces",
        {"Host": "tubelore.example.com", "Cf-Visitor": '{"scheme":"https"}'},
    )
    assert status != 401
    assert "WWW-Authenticate" not in headers
    assert headers["Strict-Transport-Security"] == "max-age=31536000"


def test_direct_local_request_is_not_challenged(caddy_url):
    # The web root is served without credentials (the SPA shows its own sign-in screen). The
    # container has no /srv/web, so Caddy answers 404 for the missing index, not 401.
    status, headers = _get(caddy_url + "/", {})
    assert status != 401
    assert "WWW-Authenticate" not in headers
    assert "Strict-Transport-Security" not in headers
