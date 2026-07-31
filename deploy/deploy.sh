#!/usr/bin/env bash
# Orchestrate a release from the operator workstation:
#   1. ship the deployment manifests to the VM
#   2. (optionally) install the production env file
#   3. run remote-deploy.sh on the VM (migrate -> pull -> up -> wait -> smoke)
#
# Prereqs: gcloud authenticated; images already built & pushed for IMAGE_SHA
# (see build-and-push.sh); VM, network, and Artifact Registry already provisioned.
#
# Usage:
#   PROJECT_ID=my-gcp-project IMAGE_SHA=abc123def456 ./deploy/deploy.sh
#
# Optional:
#   ENV_FILE=./secrets/production.env   # installed to /etc/rbac-collab-rag/production.env (mode 0600)
#   VM_NAME=rbac-collab-rag-vm  ZONE=us-east1-b  REGION=us-east1  REPO=rbac-collab-rag
#   IAP=1                               # reach the VM through IAP (default; set IAP=0 to disable)
#   PRUNE_BEFORE_PULL=0                  # skip pre-pull Docker cleanup on the VM
set -euo pipefail

PROJECT_ID="${PROJECT_ID:?set PROJECT_ID}"
IMAGE_SHA="${IMAGE_SHA:?set IMAGE_SHA (the 12-char git sha that was built & pushed)}"
REGION="${REGION:-us-east1}"
REPO="${REPO:-rbac-collab-rag}"
VM_NAME="${VM_NAME:-rbac-collab-rag-vm}"
ZONE="${ZONE:-us-east1-b}"
PRUNE_BEFORE_PULL="${PRUNE_BEFORE_PULL:-1}"
REMOTE_DIR="/opt/rbac-collab-rag"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

BASE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}"
DOCMOST_IMAGE="${BASE}/docmost:${IMAGE_SHA}"
RAG_IMAGE="${BASE}/rag-service:${IMAGE_SHA}"

# Port 22 is IAP-only (no public SSH), so tunnel through IAP by default.
IAP_FLAG="--tunnel-through-iap"
[ "${IAP:-1}" = "0" ] && IAP_FLAG=""

retry_gcloud_remote() {
  local attempt=1
  local max_attempts="${GCLOUD_REMOTE_ATTEMPTS:-5}"
  local delay="${GCLOUD_REMOTE_RETRY_DELAY:-8}"

  until "$@"; do
    if [ "$attempt" -ge "$max_attempts" ]; then
      return 1
    fi

    echo "Remote gcloud command failed; retrying in ${delay}s (${attempt}/${max_attempts})..." >&2
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

ssh_vm() { retry_gcloud_remote gcloud compute ssh "$VM_NAME" --zone "$ZONE" --project "$PROJECT_ID" $IAP_FLAG --command "$1"; }
scp_vm() { retry_gcloud_remote gcloud compute scp --zone "$ZONE" --project "$PROJECT_ID" $IAP_FLAG "$1" "${VM_NAME}:$2"; }

echo "==> Preparing remote dir ${REMOTE_DIR}"
ssh_vm "sudo mkdir -p ${REMOTE_DIR} && sudo chown \$(id -un): ${REMOTE_DIR}"

echo "==> Shipping manifests"
scp_vm "docker-compose.prod.yml" "${REMOTE_DIR}/docker-compose.prod.yml"
scp_vm "deploy/Caddyfile"        "${REMOTE_DIR}/Caddyfile"
scp_vm "rag-service/db/init.sql" "${REMOTE_DIR}/init.sql"
scp_vm "deploy/remote-deploy.sh" "${REMOTE_DIR}/remote-deploy.sh"
scp_vm "deploy/smoke-test.sh"    "${REMOTE_DIR}/smoke-test.sh"
ssh_vm "chmod +x ${REMOTE_DIR}/remote-deploy.sh ${REMOTE_DIR}/smoke-test.sh"

if [ -n "${ENV_FILE:-}" ]; then
  echo "==> Installing production env file to /etc/rbac-collab-rag/production.env (root:root 0600)"
  scp_vm "$ENV_FILE" "/tmp/rbac-collab-rag-production.env"
  ssh_vm "sudo install -D -m 0600 -o root -g root /tmp/rbac-collab-rag-production.env /etc/rbac-collab-rag/production.env && rm -f /tmp/rbac-collab-rag-production.env"
else
  echo "==> Skipping env install (ENV_FILE unset). Ensure /etc/rbac-collab-rag/production.env already exists on the VM."
fi

echo "==> Running remote deploy for ${IMAGE_SHA}"
ssh_vm "cd ${REMOTE_DIR} && sudo DOCMOST_IMAGE='${DOCMOST_IMAGE}' RAG_IMAGE='${RAG_IMAGE}' IMAGE_SHA='${IMAGE_SHA}' PRUNE_BEFORE_PULL='${PRUNE_BEFORE_PULL}' ./remote-deploy.sh"

echo "==> Deploy of ${IMAGE_SHA} complete."
