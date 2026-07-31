# RBAC-COLLAB-RAG — GCP VM Deployment Runbook

Single GCP VM running the full stack (Docmost + rag-service + Postgres/pgvector +
Redis + MinIO) behind Caddy, for ~50 users. Dev workflow is unchanged
(`dev.sh` / `docker-compose.dev.yml`); production uses immutable, SHA-tagged
images from Artifact Registry.

## Layout

| Path | Purpose |
|------|---------|
| `docker-compose.prod.yml` | Production stack (Caddy-only ingress, no published internal ports) |
| `deploy/Caddyfile` | Reverse proxy / automatic HTTPS |
| `.env.production.template` | Template for `/etc/rbac-collab-rag/production.env` (root:root, 0600) |
| `deploy/build-and-push.sh` | Build + push SHA-tagged images |
| `deploy/deploy.sh` | Orchestrate a release from the operator workstation |
| `deploy/remote-deploy.sh` | On-VM: migrate → pull → up → wait → smoke (with rollback point) |
| `deploy/smoke-test.sh` | On-VM: health + RAG auth enforcement checks |
| `deploy/backup/` | Daily pg_dump → GCS systemd timer + restore docs |

## First-time setup

Provision the VM, network, Artifact Registry, and backup storage outside this
public repo. Then:

1. **GitHub secrets** (for push-to-master CD) — in the repo settings add:
   `GCP_PROJECT_ID`, `GCP_WIF_PROVIDER` (= `wif_provider` output),
   `GCP_DEPLOYER_SA` (= `deployer_sa` output), and `PRODUCTION_ENV_B64`
   (base64-encoded contents of the filled production env file).
2. **Production env** — copy `.env.production.template` to
   `/etc/rbac-collab-rag/production.env` on the VM, fill every value, and keep it out of
   git. Use `DOMAIN=:80` before DNS and the final hostname after DNS.

## Release

**Automatic (normal path):** push to `master` → `.github/workflows/deploy.yml`
builds SHA-tagged images, pushes to Artifact Registry, and deploys over IAP.

**Manual (first deploy / from your workstation):**
```sh
gcloud auth login && gcloud auth application-default login
PROJECT_ID=my-gcp-project ./deploy/build-and-push.sh
PROJECT_ID=my-gcp-project IMAGE_SHA=<sha> ENV_FILE=/etc/rbac-collab-rag/production.env ./deploy/deploy.sh
```

`remote-deploy.sh` records the previous SHA. If readiness or the smoke test
fails it aborts and prints the rollback command (re-run `deploy.sh` with the
previous `IMAGE_SHA`). Both paths reach the VM through IAP — no public SSH.

Before pulling the new app images, `remote-deploy.sh` prunes stopped containers,
unused images, and Docker build cache, then prints Docker/filesystem usage. This
keeps old release layers from filling the VM during `docker compose pull`. Set
`PRUNE_BEFORE_PULL=0` only when explicitly troubleshooting Docker cache state.

## Backups

- **Disk snapshots** — configure daily snapshots in your cloud environment.
- **Logical pg_dump** — install the timer once on the VM:
  ```sh
  sudo /opt/rbac-collab-rag/backup/install-backup.sh
  ```
  Daily dump -> `gs://<project>-rbac-collab-rag-backups/pg/`, lifecycle-deleted after 30 days.

See `deploy/RESTORE.md` for restore procedures (test them before go-live).

## DNS cutover (after data validated, before public traffic)

1. Point the domain's A record at the `static_ip`.
2. Open ports 80/443 in your cloud firewall.
3. Set `DOMAIN=docs.example.com` and the matching `APP_URL` in
   `/etc/rbac-collab-rag/production.env`; re-deploy (or restart Caddy).
4. Confirm Caddy obtained a trusted certificate (`docker compose logs caddy`)
   **before** announcing the URL.

## Pre-traffic acceptance checklist

- [ ] Only SSH reachable externally pre-DNS; ports 5434/6380/8000/9000/9001 unreachable.
- [ ] `smoke-test.sh` passes (RAG auth returns 401 without/with-wrong token).
- [ ] Fresh install: create workspace + user, upload a PDF, ingest, search, chat.
- [ ] Reboot the VM; confirm data survives (`/srv/rbac-collab-rag/data`).
- [ ] pg_dump upload succeeds and a test restore works.
- [ ] After DNS: valid TLS cert before web ingress is announced.
