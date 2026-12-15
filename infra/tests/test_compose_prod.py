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
    "TUBELORE_USER": "x",
    "TUBELORE_PASSWORD_HASH": "x",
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
    # Hash of the password "secret"; the tests never authenticate, they only check the gate.
    password_hash = "$2a$14$TTohGX/JyjUHEJbLIAlwVea9IUgaH6g4ka8vdg3S2RtGKF7VkjB2W"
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
            "-e",
            "TUBELORE_USER=owner",
            "-e",
            f"TUBELORE_PASSWORD_HASH={password_hash}",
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
def test_plain_http_visitor_is_redirected_before_auth(caddy_url, path):
    status, headers = _get(
        caddy_url + path, {"Host": "tubelore.example.com", "Cf-Visitor": '{"scheme":"http"}'}
    )
    assert status == 308
    assert headers["Location"] == f"https://tubelore.example.com{path}"
    assert "WWW-Authenticate" not in headers


def test_https_visitor_gets_auth_challenge_and_hsts(caddy_url):
    status, headers = _get(
        caddy_url + "/v1/workspaces",
        {"Host": "tubelore.example.com", "Cf-Visitor": '{"scheme":"https"}'},
    )
    assert status == 401
    assert headers["WWW-Authenticate"].startswith("Basic")
    assert headers["Strict-Transport-Security"] == "max-age=31536000"


def test_direct_local_request_still_requires_auth(caddy_url):
    status, headers = _get(caddy_url + "/", {})
    assert status == 401
    assert "Strict-Transport-Security" not in headers
