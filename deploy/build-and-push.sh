#!/usr/bin/env bash
# Build both production images once and push them to Artifact Registry,
# tagged with the immutable Git commit SHA (plus a moving :latest convenience tag).
#
# Usage:
#   PROJECT_ID=my-gcp-project ./deploy/build-and-push.sh
#
# Output: prints the exact DOCMOST_IMAGE / RAG_IMAGE refs to deploy.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:?set PROJECT_ID}"
REGION="${REGION:-us-east1}"
REPO="${REPO:-rbac-collab-rag}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Immutable releases must come from a clean tree so the SHA fully describes them.
if [ -n "$(git status --porcelain)" ]; then
  echo "ERROR: working tree is dirty. Commit or stash before building a release." >&2
  exit 1
fi

SHA="$(git rev-parse --short=12 HEAD)"
HOST="${REGION}-docker.pkg.dev"
BASE="${HOST}/${PROJECT_ID}/${REPO}"

echo "Authenticating Docker to ${HOST}..."
gcloud auth configure-docker "$HOST" --quiet

echo "Building rag-service (${SHA})..."
docker build -t "${BASE}/rag-service:${SHA}" -t "${BASE}/rag-service:latest" ./rag-service

echo "Building docmost (${SHA})..."
docker build -t "${BASE}/docmost:${SHA}" -t "${BASE}/docmost:latest" ./docmost

echo "Pushing images..."
docker push "${BASE}/rag-service:${SHA}"
docker push "${BASE}/rag-service:latest"
docker push "${BASE}/docmost:${SHA}"
docker push "${BASE}/docmost:latest"

echo
echo "Pushed release ${SHA}. Deploy with:"
echo "  PROJECT_ID=${PROJECT_ID} IMAGE_SHA=${SHA} ./deploy/deploy.sh"
echo
echo "  DOCMOST_IMAGE=${BASE}/docmost:${SHA}"
echo "  RAG_IMAGE=${BASE}/rag-service:${SHA}"
