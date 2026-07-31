# RBAC-COLLAB-RAG

RBAC-COLLAB-RAG is a self-hosted knowledge base application built as a fork of
[Docmost](https://docmost.com). It keeps Docmost's collaborative wiki experience
and adds a custom Retrieval-Augmented Generation (RAG) service for document
ingestion, hybrid search, and source-cited AI chat over workspace content.

This repository is not the upstream Docmost project. The upstream application
source lives in [`docmost/`](docmost/), with local changes for branding,
self-hosted configuration, and integration with the companion RAG service in
[`rag-service/`](rag-service/).

## What This Fork Adds

- PDF and document ingestion into a workspace-aware RAG index.
- PostgreSQL/pgvector-backed semantic search.
- Hybrid retrieval combining full-text and vector search.
- Optional reranking for higher-quality search results.
- Streaming AI chat responses with inline source citations.
- Docmost UI integration for AI chat and RAG configuration.
- Docker Compose stacks for local development and single-VM production hosting.
- Deployment scripts for building immutable images and deploying behind Caddy.

## Architecture

| Component | Purpose |
|---|---|
| `docmost/` | Forked Docmost wiki app and web UI |
| `rag-service/` | FastAPI service for ingestion, search, and AI chat |
| PostgreSQL + pgvector | Docmost database plus vector storage |
| Redis | Queue/cache infrastructure used by Docmost |
| MinIO/S3 | Object storage for files and ingested documents |
| Caddy | Production reverse proxy and HTTPS termination |

Functional RAG endpoints require an internal service token. Health endpoints are
left open for container readiness checks.

## Local Development

The default local stack builds Docmost and the RAG service, then starts Postgres,
Redis, and MinIO:

```sh
docker compose up --build
```

Useful local URLs:

| Service | URL |
|---|---|
| Docmost | `http://localhost:3000` |
| RAG service | `http://localhost:8000` |
| PostgreSQL | `localhost:5434` |
| Redis | `localhost:6380` |
| MinIO API | `http://localhost:9000` |
| MinIO console | `http://localhost:9001` |

For infrastructure-only development, use:

```sh
docker compose -f docker-compose.dev.yml up
```

Then run the Docmost and RAG service processes from their source directories as
needed.

## Configuration

Local development can use `.env` or `.env.local`, but those files must remain
private. Commit only examples or templates.

Production configuration is based on
[`.env.production.template`](.env.production.template). Copy it to the target
host, fill in real values there, and keep the filled file out of Git.

Workspace AI provider settings, including OpenAI and optional Cohere keys, are
configured through the application UI under workspace settings. They are stored
through Docmost's workspace configuration flow rather than committed to the
repository.

## Deployment

Production deployment is documented in [DEPLOYMENT.md](DEPLOYMENT.md). The
intended production layout is a single VM running:

- Caddy as the only public service on ports 80/443.
- Docmost, RAG service, Postgres, Redis, and MinIO on the private Docker network.
- Persistent data mounted under `/srv/rbac-collab-rag/data`.

The production Compose file requires explicit secrets and immutable image tags:

```sh
docker compose -f docker-compose.prod.yml --env-file /etc/rbac-collab-rag/production.env up -d
```

## Public Repository Notes

Before publishing this repository publicly, make sure Git history is clean. Do
not rely only on deleting secret files from the latest commit.

At minimum:

- Remove committed `.env`, `.env.production`, OAuth client JSON, Terraform state,
  `tfvars`, private notes, and local test payloads.
- Rotate any secret that was ever committed.
- Rewrite history or publish from a fresh clean snapshot.
- Store production values in host-local files or GitHub Actions secrets only.

The `.gitignore` is set up to keep common local secrets and generated payloads
out of future commits, but it cannot protect secrets already present in history.

## Upstream Docmost

Docmost is an open-source collaborative wiki and documentation platform. See
[`docmost/README.md`](docmost/README.md) and the
[official Docmost documentation](https://docmost.com/docs) for upstream features,
development notes, and project background.

## License

Docmost core is licensed under AGPL-3.0, with upstream enterprise components
covered by Docmost's enterprise license terms. This fork preserves the upstream
license structure in `docmost/`. Review upstream licensing before redistributing
or hosting modified enterprise code.
