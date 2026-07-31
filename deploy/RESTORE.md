# Restore Procedures

Two independent recovery paths. **Test both before opening production traffic.**

## A. Logical restore from a pg_dump (single database)

Use when the data is corrupted but the VM/disk is healthy, or to clone into a
fresh environment.

```sh
# On the VM. List available dumps:
gcloud storage ls gs://<project>-rbac-collab-rag-backups/pg/

# Download the chosen dump:
gcloud storage cp gs://<project>-rbac-collab-rag-backups/pg/docmost-<timestamp>.sql.gz /tmp/

# Identify the running db container:
DB_CID=$(docker ps -q -f label=com.docker.compose.service=db)

# Restore (this OVERWRITES current data — stop the app first):
cd /opt/rbac-collab-rag
sudo DOCMOST_IMAGE=… RAG_IMAGE=… docker compose -f docker-compose.prod.yml \
  --env-file /etc/rbac-collab-rag/production.env stop docmost rag

# Drop & recreate is destructive; prefer restoring into a clean DB.
gunzip -c /tmp/docmost-<timestamp>.sql.gz \
  | docker exec -i -e PGPASSWORD="$POSTGRES_PASSWORD" "$DB_CID" \
      psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"

# Restart the app:
sudo DOCMOST_IMAGE=… RAG_IMAGE=… docker compose -f docker-compose.prod.yml \
  --env-file /etc/rbac-collab-rag/production.env up -d
```

Notes:
- The dump is `--no-owner --no-privileges`, so it restores cleanly under the
  configured `POSTGRES_USER`.
- MinIO object data is **not** in the pg_dump. For a full logical clone you also
  need the MinIO contents (covered by disk snapshots, below).

## B. Full restore from a disk snapshot (whole data disk)

Use for disk failure, accidental deletion, or VM loss. Snapshots cover Postgres,
Redis, MinIO, and Caddy state together — a consistent point-in-time of
`/srv/rbac-collab-rag/data`.

```sh
# List snapshots:
gcloud compute snapshots list --filter="sourceDisk~rbac-collab-rag-data"

# Create a new disk from a snapshot:
gcloud compute disks create rbac-collab-rag-data-restored \
  --source-snapshot=<snapshot-name> --zone=us-east1-b --type=pd-balanced

# Stop the VM, detach the bad disk, attach the restored one as device rbac-collab-rag-data:
gcloud compute instances stop rbac-collab-rag-vm --zone=us-east1-b
gcloud compute instances detach-disk rbac-collab-rag-vm --disk=rbac-collab-rag-data --zone=us-east1-b
gcloud compute instances attach-disk rbac-collab-rag-vm \
  --disk=rbac-collab-rag-data-restored --device-name=rbac-collab-rag-data --zone=us-east1-b
gcloud compute instances start rbac-collab-rag-vm --zone=us-east1-b
```

The VM startup script mounts the existing filesystem by UUID at
`/srv/rbac-collab-rag/data` (it never reformats a disk that already has a filesystem), and
the stack comes back up against the restored data.

> Restoring by swapping in a new disk is intentional; keep the original disk
> until the restored environment has been verified.
