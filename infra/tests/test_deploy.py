"""Behavior checks for infra/deploy/tubelore-deploy.sh.

The real script runs against a temp bare "origin", a clone as REPO_DIR and a stub `docker`
placed first on PATH that logs its argv and the deploy env vars.
"""

import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "deploy" / "tubelore-deploy.sh"
IMAGES = "registry.test/tubelore"
ENV_FILE = ".en" + "v"  # fake per-test file, never a real one

STUB_DOCKER = """#!/usr/bin/env bash
echo "docker $* [IMAGES=${TUBELORE_IMAGES-} TAG=${TUBELORE_TAG-}]" >> "$STUB_LOG"
case "$*" in
  "manifest inspect "*)
    if [[ -n "${STUB_MANIFEST_ERROR:-}" ]]; then echo "$STUB_MANIFEST_ERROR" >&2; exit 1; fi
    for name in ${STUB_MISSING:-}; do
      if [[ "$*" == *"/$name:"* ]]; then echo "manifest unknown" >&2; exit 1; fi
    done
    exit 0 ;;
  *" pull"*)
    # Simulates the checkout rewriting the running deployer script in place.
    if [[ -n "${STUB_REWRITE_SCRIPT:-}" ]]; then printf 'exit 42\n' > "$STUB_REWRITE_SCRIPT"; fi
    exit 0 ;;
  *" up "*) exit "${STUB_UP_EXIT:-0}" ;;
  "image prune "*) exit "${STUB_PRUNE_EXIT:-0}" ;;
  *" ps "*) echo brain-container; exit 0 ;;
  "inspect "*) echo "${STUB_HEALTH:-healthy}"; exit 0 ;;
esac
exit 0
"""


def git(cwd: Path, *args: str) -> str:
    out = subprocess.run(
        ["git", "-c", "user.email=t@t", "-c", "user.name=t", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    )
    return out.stdout.strip()


class Rig:
    def __init__(self, root: Path):
        self.root = root
        self.origin = root / "origin.git"
        self.work = root / "work"
        self.repo = root / "repo"
        self.state = root / "state"
        self.log = root / "docker.log"
        bindir = root / "bin"
        bindir.mkdir()
        stub = bindir / "docker"
        stub.write_text(STUB_DOCKER)
        stub.chmod(0o755)
        self.bindir = bindir
        git(root, "init", "--bare", "-b", "main", str(self.origin))
        git(root, "clone", str(self.origin), str(self.work))
        self.commit("one")
        git(root, "clone", str(self.origin), str(self.repo))
        (self.repo / ENV_FILE).write_text("SECRET=fake\n")
        self.log.touch()

    def commit(self, name: str) -> str:
        (self.work / name).write_text(name)
        git(self.work, "add", name)
        git(self.work, "commit", "-m", name)
        git(self.work, "push", "origin", "main")
        return git(self.work, "rev-parse", "HEAD")

    def head(self) -> str:
        return git(self.repo, "rev-parse", "HEAD")

    def recorded(self) -> str | None:
        f = self.state / "deployed-sha"
        return f.read_text().strip() if f.exists() else None

    def docker_calls(self) -> list[str]:
        return self.log.read_text().splitlines()

    def run(self, **extra: str) -> subprocess.CompletedProcess:
        script = Path(extra.pop("_script", str(SCRIPT)))
        env = {
            **os.environ,
            "PATH": f"{self.bindir}:{os.environ['PATH']}",
            "DEPLOY_CONFIG": str(self.root / "none"),
            "REPO_DIR": str(self.repo),
            "STATE_DIR": str(self.state),
            "IMAGES": IMAGES,
            "PROFILES": "tunnel",
            "HEALTH_TIMEOUT": "2",
            "HEALTH_INTERVAL": "1",
            "STUB_LOG": str(self.log),
            **extra,
        }
        return subprocess.run(
            ["bash", str(script)], env=env, capture_output=True, text=True, timeout=60
        )


@pytest.fixture
def rig(tmp_path: Path) -> Rig:
    return Rig(tmp_path)


def test_target_equals_recorded_is_noop(rig: Rig):
    target = rig.commit("two")
    rig.state.mkdir()
    (rig.state / "deployed-sha").write_text(target + "\n")
    before = rig.head()
    r = rig.run()
    assert r.returncode == 0, r.stderr
    assert rig.docker_calls() == []
    assert rig.head() == before
    assert rig.recorded() == target


@pytest.mark.parametrize("missing", ["python", "gateway", "web"])
def test_missing_image_waits(rig: Rig, missing: str):
    target = rig.commit("two")
    before = rig.head()
    r = rig.run(STUB_MISSING=missing)
    assert r.returncode == 0, r.stderr
    assert f"waiting for images for {target}" in r.stdout + r.stderr
    calls = rig.docker_calls()
    assert calls
    assert all(c.startswith("docker manifest inspect") for c in calls)
    assert rig.head() == before
    assert rig.recorded() is None


def test_deploys_target(rig: Rig):
    target = rig.commit("two")
    r = rig.run()
    assert r.returncode == 0, r.stderr
    assert rig.head() == target
    detached = subprocess.run(
        ["git", "symbolic-ref", "-q", "HEAD"], cwd=rig.repo, capture_output=True
    )
    assert detached.returncode != 0
    assert (rig.repo / ENV_FILE).read_text() == "SECRET=fake\n"
    calls = rig.docker_calls()
    for name in ("python", "gateway", "web"):
        prefix = f"docker manifest inspect {IMAGES}/{name}:sha-{target}"
        assert any(c.startswith(prefix) for c in calls)
    base = f"docker compose -f infra/compose.prod.yml --env-file {ENV_FILE} --profile tunnel"
    tag_env = f"[IMAGES={IMAGES} TAG=sha-{target}]"
    pull = next(i for i, c in enumerate(calls) if c == f"{base} pull {tag_env}")
    up = next(
        i for i, c in enumerate(calls) if c == f"{base} up -d --remove-orphans --no-build {tag_env}"
    )
    assert pull < up
    assert rig.recorded() == target


def test_up_failure_not_recorded(rig: Rig):
    rig.commit("two")
    r = rig.run(STUB_UP_EXIT="1")
    assert r.returncode != 0
    assert rig.recorded() is None


def test_unhealthy_brain_not_recorded(rig: Rig):
    rig.commit("two")
    r = rig.run(STUB_HEALTH="starting")
    assert r.returncode != 0
    assert rig.recorded() is None


def test_lock_held_skips(rig: Rig):
    rig.commit("two")
    before = rig.head()
    holder = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        rig.state.mkdir()
        lock = rig.state / "lock"
        lock.mkdir()
        (lock / "pid").write_text(str(holder.pid))
        r = rig.run()
    finally:
        holder.kill()
        holder.wait()
    assert r.returncode == 0, r.stderr
    assert rig.docker_calls() == []
    assert rig.head() == before
    assert rig.recorded() is None


def _compose_calls(rig: Rig, verb: str) -> list[str]:
    return [c for c in rig.docker_calls() if c.startswith("docker compose") and f" {verb} " in c]


def test_empty_profiles_disables_profiles(rig: Rig):
    target = rig.commit("two")
    r = rig.run(PROFILES="")
    assert r.returncode == 0, r.stderr
    base = f"docker compose -f infra/compose.prod.yml --env-file {ENV_FILE}"
    assert f"{base} pull [IMAGES={IMAGES} TAG=sha-{target}]" in rig.docker_calls()
    assert not any("--profile" in c for c in rig.docker_calls())
    assert rig.recorded() == target


def test_comma_separated_profiles_are_passed_literally(rig: Rig):
    rig.commit("two")
    r = rig.run(PROFILES="tunnel,worker,*")
    assert r.returncode == 0, r.stderr
    (pull,) = _compose_calls(rig, "pull")
    assert "--profile tunnel --profile worker --profile * pull" in pull
    assert "--profile one" not in pull and "--profile two" not in pull


def test_registry_error_fails_loudly(rig: Rig):
    rig.commit("two")
    before = rig.head()
    r = rig.run(STUB_MANIFEST_ERROR="denied: denied")
    assert r.returncode != 0
    assert "denied: denied" in r.stderr
    assert "waiting for images" not in r.stdout + r.stderr
    assert _compose_calls(rig, "pull") == [] and _compose_calls(rig, "up") == []
    assert rig.head() == before
    assert rig.recorded() is None


def test_fresh_lock_without_pid_is_respected(rig: Rig):
    rig.commit("two")
    before = rig.head()
    rig.state.mkdir()
    (rig.state / "lock").mkdir()
    r = rig.run()
    assert r.returncode == 0, r.stderr
    assert "another run is in progress" in r.stdout
    assert rig.docker_calls() == []
    assert (rig.state / "lock").is_dir()
    assert rig.head() == before
    assert rig.recorded() is None


def test_stale_lock_without_pid_is_reclaimed(rig: Rig):
    target = rig.commit("two")
    rig.state.mkdir()
    lock = rig.state / "lock"
    lock.mkdir()
    old = lock.stat().st_mtime - 3600
    os.utime(lock, (old, old))
    r = rig.run()
    assert r.returncode == 0, r.stderr
    assert "reclaiming stale lock" in r.stdout
    assert rig.recorded() == target
    assert not lock.exists()


def test_dead_holder_lock_is_reclaimed(rig: Rig):
    target = rig.commit("two")
    dead = subprocess.Popen([sys.executable, "-c", "pass"])
    dead.wait()
    rig.state.mkdir()
    lock = rig.state / "lock"
    lock.mkdir()
    (lock / "pid").write_text(str(dead.pid))
    r = rig.run()
    assert r.returncode == 0, r.stderr
    assert rig.recorded() == target
    assert not lock.exists()


@pytest.mark.parametrize("value", ["tunnel, worker", " tunnel ,worker "])
def test_profiles_are_trimmed(rig: Rig, value: str):
    rig.commit("two")
    r = rig.run(PROFILES=value)
    assert r.returncode == 0, r.stderr
    (pull,) = _compose_calls(rig, "pull")
    assert "--profile tunnel --profile worker pull" in pull


@pytest.mark.parametrize(
    "msg",
    [
        'error getting credentials - err: exec: "docker-credential-pass": '
        "executable file not found in $PATH",
        "docker: command not found",
    ],
)
def test_non_registry_errors_fail_loudly(rig: Rig, msg: str):
    rig.commit("two")
    before = rig.head()
    r = rig.run(STUB_MANIFEST_ERROR=msg)
    assert r.returncode != 0
    assert msg in r.stderr
    assert "waiting for images" not in r.stdout + r.stderr
    assert rig.head() == before
    assert rig.recorded() is None


PRUNE = (
    "docker image prune -af --filter "
    "label=org.opencontainers.image.source=https://github.com/BrunoMont2003/tubelore"
)


def test_deploy_prunes_unused_project_images_last(rig: Rig):
    target = rig.commit("two")
    r = rig.run()
    assert r.returncode == 0, r.stderr
    calls = rig.docker_calls()
    assert calls[-1].startswith(PRUNE + " ")
    assert sum(c.startswith("docker image prune") for c in calls) == 1
    assert rig.recorded() == target


def test_prune_failure_keeps_the_deploy(rig: Rig):
    target = rig.commit("two")
    r = rig.run(STUB_PRUNE_EXIT="1")
    assert r.returncode == 0, r.stderr
    assert "image prune failed" in r.stderr
    assert rig.recorded() == target


def test_failed_deploy_does_not_prune(rig: Rig):
    rig.commit("two")
    r = rig.run(STUB_UP_EXIT="1")
    assert r.returncode != 0
    assert not any(c.startswith("docker image prune") for c in rig.docker_calls())


def test_script_rewritten_in_place_mid_run_still_completes(rig: Rig):
    # systemd runs the deployer from the checkout it is about to update; bash reads scripts
    # lazily, so the whole script must be parsed before anything runs.
    target = rig.commit("two")
    running = rig.root / "running-deploy.sh"
    running.write_text(SCRIPT.read_text())
    r = rig.run(_script=str(running), STUB_REWRITE_SCRIPT=str(running))
    assert r.returncode == 0, r.stderr
    assert running.read_text() == "exit 42\n"
    assert rig.recorded() == target
