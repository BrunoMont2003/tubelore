#!/usr/bin/env bash
# Pull-based deployer: run by tubelore-deploy.timer on the VM. See docs/06-deploy.md.
#
# Each run: lock, fetch, and if origin/$BRANCH moved and its three images are published,
# check it out (detached), pull + up the stack, wait for brain to be healthy, record the sha.
# Any failure leaves the sha unrecorded and exits non-zero so the next tick retries.
set -euo pipefail

CONFIG_FILE="${DEPLOY_CONFIG:-/etc/default/tubelore-deploy}"
VARS=(REPO_DIR BRANCH IMAGES PROFILES STATE_DIR HEALTH_TIMEOUT HEALTH_INTERVAL)

# Precedence: environment > config file > defaults.
saved=()
for v in "${VARS[@]}"; do
  if [[ -n "${!v+x}" ]]; then saved+=("$v=${!v}"); fi
done
if [[ -r "$CONFIG_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
fi
for kv in ${saved[@]+"${saved[@]}"}; do
  printf -v "${kv%%=*}" '%s' "${kv#*=}"
done

: "${REPO_DIR:=/home/ubuntu/tubelore}"
: "${BRANCH:=main}"
: "${IMAGES:=ghcr.io/brunomont2003/tubelore}"
: "${PROFILES:=tunnel}"
: "${STATE_DIR:=/var/lib/tubelore-deploy}"
: "${HEALTH_TIMEOUT:=300}"
: "${HEALTH_INTERVAL:=5}"

log() { echo "tubelore-deploy: $*"; }

mkdir -p "$STATE_DIR"

# Lock: mkdir is atomic and portable; a dead holder's lock is reclaimed.
LOCK="$STATE_DIR/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [[ -n "$holder" ]] && kill -0 "$holder" 2>/dev/null; then
    log "another run is in progress (pid $holder), skipping"
    exit 0
  fi
  log "reclaiming stale lock"
fi
echo $$ >"$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT

cd "$REPO_DIR"
git fetch --quiet origin "$BRANCH"
target="$(git rev-parse "origin/$BRANCH")"
recorded="$(cat "$STATE_DIR/deployed-sha" 2>/dev/null || true)"

if [[ "$target" == "$recorded" ]]; then
  exit 0
fi

for name in python gateway web; do
  if ! docker manifest inspect "$IMAGES/$name:sha-$target" >/dev/null 2>&1; then
    log "waiting for images for $target"
    exit 0
  fi
done

log "deploying $target"
git checkout --quiet --detach "$target"

export TUBELORE_IMAGES="$IMAGES"
export TUBELORE_TAG="sha-$target"

compose=(docker compose -f infra/compose.prod.yml --env-file .env)
for p in ${PROFILES//,/ }; do
  compose+=(--profile "$p")
done

"${compose[@]}" pull
"${compose[@]}" up -d --remove-orphans

deadline=$((SECONDS + HEALTH_TIMEOUT))
while :; do
  cid="$("${compose[@]}" ps -q brain 2>/dev/null || true)"
  status=""
  if [[ -n "$cid" ]]; then
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
  fi
  if [[ "$status" == "healthy" ]]; then
    break
  fi
  if ((SECONDS >= deadline)); then
    log "brain not healthy for $target after ${HEALTH_TIMEOUT}s (status: ${status:-unknown})" >&2
    exit 1
  fi
  sleep "$HEALTH_INTERVAL"
done

echo "$target" >"$STATE_DIR/deployed-sha"
log "deployed $target"
