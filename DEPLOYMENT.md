# Production Deployment

This repo contains the RBAC-COLLAB-RAG application code and Docker deployment
scripts. It intentionally does not contain production secrets, OAuth client JSON,
Terraform, Terraform state, cloud project IDs, public IP addresses, or filled env
files.

## Runtime Layout

The production stack runs behind Caddy using `docker-compose.prod.yml`:

| Service | Role | Public? |
|---|---|---|
| caddy | Reverse proxy and HTTPS termination | Yes, 80/443 |
| docmost | Wiki app and UI | No |
| rag-service | PDF ingest, search, and AI chat | No |
| postgres | Database and vector store | No |
| redis | Queue/cache | No |
| minio | S3-compatible object storage | No |

Only Caddy should be exposed publicly. Database, Redis, MinIO, and RAG service
ports should stay private to the Docker network or host firewall.

## Secrets

Production secrets are host-local configuration, not repository files.

1. Copy `.env.production.template` to the target host, for example
   `/etc/rbac-collab-rag/production.env`.
2. Fill every placeholder with real values.
3. Set ownership and permissions so only the deploy user/root can read it.
4. For GitHub Actions deployment, store the base64-encoded file in the
   `PRODUCTION_ENV_B64` GitHub secret.

Generate fresh values before using a public repo:

```sh
openssl rand -base64 48   # APP_SECRET
openssl rand -base64 32   # database/redis/minio passwords
openssl rand -hex 32      # RAG_INTERNAL_TOKEN
```

Workspace AI and SMTP credentials are configured in the app UI under Settings >
Integrations and are encrypted by Docmost before storage.

## Deployment

Manual deploy from an operator workstation:

```sh
gcloud auth login
gcloud auth application-default login
PROJECT_ID=my-gcp-project ./deploy/build-and-push.sh
PROJECT_ID=my-gcp-project IMAGE_SHA=<sha> ENV_FILE=/etc/rbac-collab-rag/production.env ./deploy/deploy.sh
```

Automatic deployment uses `.github/workflows/deploy.yml`. Configure these GitHub
secrets before enabling it:

| Secret | Purpose |
|---|---|
| `GCP_PROJECT_ID` | Target Google Cloud project |
| `GCP_WIF_PROVIDER` | Workload Identity Federation provider |
| `GCP_DEPLOYER_SA` | Deployer service account |
| `PRODUCTION_ENV_B64` | Base64-encoded production env file |

The workflow builds immutable SHA-tagged images, pushes them to Artifact Registry,
copies the decoded production env to the runner's temp directory, and deploys to
the VM over IAP with `deploy/deploy.sh`.

## Data Persistence

Container data should be mounted on persistent host storage, for example:

```text
/srv/rbac-collab-rag/data/postgres
/srv/rbac-collab-rag/data/minio
/srv/rbac-collab-rag/data/redis
/srv/rbac-collab-rag/data/caddy
```

Normal redeploys replace containers and keep these mounts. Destructive operations
such as deleting volumes, removing the data disk, or running `docker compose down
-v` can destroy data.

## Public Repo Checklist

- No filled `.env` or `.env.production` files are committed.
- No OAuth client JSON or service account key files are committed.
- No Terraform files, state, plans, or tfvars are committed.
- GitHub secrets contain deployment credentials and production env data.
- Any credentials that were previously committed have been rotated.
