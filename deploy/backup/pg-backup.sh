#!/usr/bin/env bash
# Daily logical PostgreSQL backup. Runs ON the VM via systemd timer.
# Dumps the database from the running container, compresses it, uploads it to
# the private GCS backup bucket, and verifies the upload.
#
# Complements (does not replace) persistent-disk snapshots: snapshots restore
# the whole disk; pg_dump gives a portable,
# point-in-time logical copy.
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/rbac-collab-rag/production.env}"
[ -f "$ENV_FILE" ] || { echo "ERROR: $ENV_FILE not found" >&2; exit 1; }

# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
BUCKET="${BACKUP_BUCKET:-${PROJECT_ID}-rbac-collab-rag-backups}"
PG_USER="${POSTGRES_USER:?POSTGRES_USER missing from env}"
PG_DB="${POSTGRES_DB:?POSTGRES_DB missing from env}"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
OBJECT="pg/${PG_DB}-${TS}.sql.gz"
TMP="$(mktemp -d)"
LOCAL="${TMP}/${PG_DB}-${TS}.sql.gz"
trap 'rm -rf "$TMP"' EXIT

DB_CID="$(docker ps -q -f "label=com.docker.compose.service=db" | head -n1)"
[ -n "$DB_CID" ] || { echo "ERROR: db container not running" >&2; exit 1; }

echo "Dumping ${PG_DB} -> ${LOCAL}"
docker exec -e PGPASSWORD="${POSTGRES_PASSWORD:-}" "$DB_CID" \
  pg_dump -U "$PG_USER" --no-owner --no-privileges "$PG_DB" \
  | gzip -9 > "$LOCAL"

# A near-empty gzip means the dump failed silently; guard against it.
SIZE="$(stat -c%s "$LOCAL")"
[ "$SIZE" -gt 100 ] || { echo "ERROR: dump suspiciously small (${SIZE} bytes)" >&2; exit 1; }

echo "Uploading to gs://${BUCKET}/${OBJECT} (${SIZE} bytes)"
gcloud storage cp "$LOCAL" "gs://${BUCKET}/${OBJECT}"

# Verify the object exists remotely before declaring success.
gcloud storage objects describe "gs://${BUCKET}/${OBJECT}" >/dev/null \
  || { echo "ERROR: upload verification failed" >&2; exit 1; }

echo "Backup complete: gs://${BUCKET}/${OBJECT}"
