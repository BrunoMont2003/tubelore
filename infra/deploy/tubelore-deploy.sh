#!/usr/bin/env bash
# Pull-based deployer: run by tubelore-deploy.timer on the VM. See docs/06-deploy.md.
#
# Each run: lock, fetch, and if origin/$BRANCH moved and its three images are published,
# check it out (detached), pull + up the stack, wait for brain to be healthy, record the sha.
# Any failure leaves the sha unrecorded and exits non-zero so the next tick retries.
set -euo pipefail

# Everything runs inside main, called on the last line: bash reads a script lazily, and this one
# checks out the commit that may replace this very file, so it must be fully parsed first.
main() {
  CONFIG_FILE="${DEPLOY_CONFIG:-/etc/default/tubelore-deploy}"
  VARS=(REPO_DIR BRANCH IMAGES PROFILES STATE_DIR HEALTH_TIMEOUT HEALTH_INTERVAL LOCK_STALE_AFTER IMAGE_SOURCE)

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
  # An explicitly empty PROFILES enables no profile, so `=` rather than `:=`.
  : "${PROFILES=tunnel}"
  : "${STATE_DIR:=/var/lib/tubelore-deploy}"
  : "${HEALTH_TIMEOUT:=300}"
  : "${HEALTH_INTERVAL:=5}"
  : "${LOCK_STALE_AFTER:=900}"
  # CI labels every published image with its source repository; pruning filters on it.
  : "${IMAGE_SOURCE:=https://github.com/BrunoMont2003/tubelore}"

  log() { echo "tubelore-deploy: $*"; }

  mkdir -p "$STATE_DIR"

  # Lock: mkdir is atomic and portable (flock is missing on macOS, where the tests run). A lock is
  # reclaimed only when its holder is dead, or when it has no pid yet and is older than
  # LOCK_STALE_AFTER seconds (a fresh pid-less lock belongs to a run that is starting).
  LOCK="$STATE_DIR/lock"
  lock_is_stale() {
    local holder
    holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [[ -n "$holder" ]]; then
      if kill -0 "$holder" 2>/dev/null; then return 1; fi
    else
      [[ -n "$(find "$LOCK" -maxdepth 0 -mmin "+$((LOCK_STALE_AFTER / 60))" 2>/dev/null)" ]]
    fi
  }
  if ! mkdir "$LOCK" 2>/dev/null; then
    if ! lock_is_stale; then
      log "another run is in progress, skipping"
      exit 0
    fi
    log "reclaiming stale lock"
    rm -rf "$LOCK"
    if ! mkdir "$LOCK" 2>/dev/null; then
      log "another run reclaimed the lock first, skipping"
      exit 0
    fi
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
    image="$IMAGES/$name:sha-$target"
    if ! err="$(docker manifest inspect "$image" 2>&1 >/dev/null)"; then
      # Only "not published yet" means wait; auth or network errors must surface in the journal.
      if [[ "$err" =~ manifest\ unknown|no\ such\ manifest ]]; then
        log "waiting for images for $target"
        exit 0
      fi
      log "cannot inspect $image: $err" >&2
      exit 1
    fi
  done

  log "deploying $target"
  git checkout --quiet --detach "$target"

  export TUBELORE_IMAGES="$IMAGES"
  export TUBELORE_TAG="sha-$target"

  compose=(docker compose -f infra/compose.prod.yml --env-file .env)
  IFS=, read -r -a profiles <<<"$PROFILES"
  for p in ${profiles[@]+"${profiles[@]}"}; do
    p="${p//[[:space:]]/}" # "tunnel, worker" must not pass " worker" to compose
    if [[ -n "$p" ]]; then compose+=(--profile "$p"); fi
  done

  "${compose[@]}" pull
  # --no-build: production only runs CI-published images, never builds from the checkout.
  "${compose[@]}" up -d --remove-orphans --no-build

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

  # Each deploy pulls ~2.4 GB of new images; drop the project's images no container uses anymore
  # so the disk does not fill up. Rollback is a revert on main, which publishes fresh images.
  if ! docker image prune -af --filter "label=org.opencontainers.image.source=$IMAGE_SOURCE" >/dev/null; then
    log "image prune failed; the deploy itself succeeded" >&2
  fi
}

main "$@"
exit
