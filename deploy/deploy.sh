#!/usr/bin/env bash
# Deploys what is on `main` in both repositories to this server. Run by GitHub Actions through a restricted SSH key
# (see deploy/README.md, "Automatic deploy"), or by hand: bash /opt/msbd/backend/deploy/deploy.sh
#
# Safe by design: images are built BEFORE anything is stopped, so a failed build leaves the running site alone.
# Migrations are applied before the new containers start; they are never rolled back automatically.
set -euo pipefail

ROOT=/opt/msbd
LOCK=/tmp/msbd-deploy.lock
log() { printf '\n[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

# Two repositories can finish their checks at the same moment: the second deploy waits for the first.
exec 9>"$LOCK"
flock 9

for repo in backend frontend; do
  log "Updating $repo"
  git -C "$ROOT/$repo" fetch --quiet origin main
  git -C "$ROOT/$repo" checkout --quiet main
  git -C "$ROOT/$repo" merge --ff-only --quiet origin/main
  printf '  %s at %s\n' "$repo" "$(git -C "$ROOT/$repo" log -1 --format='%h %s')"
done

cd "$ROOT/backend/deploy"

log "Building images (the running site is untouched until this succeeds)"
docker compose --profile tools build

log "Applying database migrations, if any"
docker compose run --rm tools

log "Starting the new containers and waiting until they are healthy"
docker compose up -d --wait --wait-timeout 240

log "State"
docker compose ps

log "Removing old images"
docker image prune -f >/dev/null

log "Deploy finished"
