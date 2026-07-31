#!/usr/bin/env bash
# Runs ON the VM (invoked by deploy.sh via SSH, as root). Performs a single
# release: record rollback point -> pull -> migrate -> start -> wait -> smoke.
#
# Required env (exported by deploy.sh):
#   DOCMOST_IMAGE  RAG_IMAGE  IMAGE_SHA
set -euo pipefail

DOCMOST_IMAGE="${DOCMOST_IMAGE:?set DOCMOST_IMAGE}"
RAG_IMAGE="${RAG_IMAGE:?set RAG_IMAGE}"
IMAGE_SHA="${IMAGE_SHA:?set IMAGE_SHA}"

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="/etc/rbac-collab-rag/production.env"
STATE_FILE="${DIR}/.current_sha"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE not found. Install it before deploying." >&2
  exit 1
fi

export DOCMOST_IMAGE RAG_IMAGE
COMPOSE=(docker compose -f "${DIR}/docker-compose.prod.yml" --env-file "$ENV_FILE")

disk_report() {
  echo "Docker disk usage:"
  docker system df || true
  echo "Filesystem usage:"
  df -h / /var/lib/docker /var/lib/containerd 2>/dev/null || df -h /
}

cleanup_docker_for_pull() {
  echo "==> Docker disk usage before cleanup"
  disk_report

  echo "==> Pruning unused Docker objects before image pull"
  docker container prune -f || true
  docker image prune -af || true
  docker builder prune -af || true

  echo "==> Docker disk usage after cleanup"
  disk_report
}

# --- Record rollback point ---------------------------------------------------
PREV_SHA="$(cat "$STATE_FILE" 2>/dev/null || echo "")"
if [ -n "$PREV_SHA" ]; then
  echo "Current release (rollback target): ${PREV_SHA}"
else
  echo "No previous release recorded (first deploy)."
fi

# --- Pull immutable images ---------------------------------------------------
if [ "${PRUNE_BEFORE_PULL:-1}" = "1" ]; then
  cleanup_docker_for_pull
else
  echo "==> Skipping Docker cleanup before pull (PRUNE_BEFORE_PULL=0)"
  disk_report
fi

echo "==> Pulling ${IMAGE_SHA}"
"${COMPOSE[@]}" pull docmost rag-service

# --- Bring up data services first so migrations have a database --------------
echo "==> Starting data services"
"${COMPOSE[@]}" up -d db redis minio

echo "==> Waiting for Postgres to be healthy"
for i in $(seq 1 30); do
  if "${COMPOSE[@]}" exec -T db pg_isready -q; then break; fi
  sleep 2
  [ "$i" -eq 30 ] && { echo "Postgres did not become ready" >&2; exit 1; }
done

# --- RAG schema migration (Docmost migrates itself on startup) ---------------
echo "==> Running RAG schema migration"
"${COMPOSE[@]}" --profile jobs run --rm rag-migrate

# --- Roll out the application ------------------------------------------------
echo "==> Starting application"
"${COMPOSE[@]}" up -d

# --- Wait for Docmost (runs DB migrations on startup, then serves) -----------
echo "==> Waiting for Docmost (startup migrations + boot)"
ok=0
for i in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T docmost node -e "require('http').get('http://localhost:3000/api/health/live',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))" 2>/dev/null; then
    ok=1; break
  fi
  sleep 3
done
if [ "$ok" -ne 1 ]; then
  echo "ERROR: Docmost did not become healthy (check startup migrations)." >&2
  "${COMPOSE[@]}" logs --tail=40 docmost >&2 || true
  echo "Rollback: re-run deploy.sh with IMAGE_SHA=${PREV_SHA:-<previous>}" >&2
  exit 1
fi

# --- Wait for readiness ------------------------------------------------------
echo "==> Waiting for RAG readiness"
ok=0
for i in $(seq 1 30); do
  if "${COMPOSE[@]}" exec -T rag-service python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://localhost:8000/health/ready').status==200 else 1)" 2>/dev/null; then
    ok=1; break
  fi
  sleep 2
done
if [ "$ok" -ne 1 ]; then
  echo "ERROR: RAG did not become ready." >&2
  echo "Rollback: re-run deploy.sh with IMAGE_SHA=${PREV_SHA:-<previous>}" >&2
  exit 1
fi

# --- Smoke test --------------------------------------------------------------
echo "==> Smoke test"
if ! "${DIR}/smoke-test.sh"; then
  echo "ERROR: smoke test failed for ${IMAGE_SHA}." >&2
  echo "Rollback: re-run deploy.sh with IMAGE_SHA=${PREV_SHA:-<previous>}" >&2
  exit 1
fi

# --- Commit the new release as the rollback point ----------------------------
echo "$IMAGE_SHA" > "$STATE_FILE"
echo "==> Release ${IMAGE_SHA} is live. Previous: ${PREV_SHA:-none}"
