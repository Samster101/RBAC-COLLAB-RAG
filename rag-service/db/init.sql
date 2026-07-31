-- RAG service shared database init.
-- Workspace-specific RAG tables are provisioned in ws_<workspace_id> schemas
-- by the application at runtime.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Per-workspace tables (rag_documents, rag_chunks, rag_jobs, rag_document_access)
-- live in ws_<workspace_id> schemas and are provisioned at runtime by
-- db.connection.ensure_workspace_schema(). Only the shared dispatch table below
-- belongs in the public schema.

-- Public dispatch table: always in the public schema, never in per-workspace schemas.
-- The worker polls this table without SET search_path; it learns workspace_id here
-- and only reaches into per-workspace schemas for the actual document/chunk data.
CREATE TABLE IF NOT EXISTS rag_job_queue (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID NOT NULL,
    document_id   UUID NOT NULL,
    job_type      VARCHAR(32) NOT NULL,
    status        VARCHAR(32) NOT NULL DEFAULT 'queued',
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 5,
    next_retry_at TIMESTAMPTZ,
    heartbeat_at  TIMESTAMPTZ,
    started_at    TIMESTAMPTZ,
    completed_at  TIMESTAMPTZ,
    error         TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rag_job_queue_status
    ON rag_job_queue(status, next_retry_at)
    WHERE status = 'queued';

-- Durable outbox for uploaded PDF sources. An intent is committed before an
-- upload starts and removed atomically when its document rows are committed.
CREATE TABLE IF NOT EXISTS rag_source_cleanup_queue (
    storage_key    TEXT PRIMARY KEY,
    workspace_id   UUID NOT NULL,
    document_id    UUID NOT NULL,
    available_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    attempt_count  INTEGER NOT NULL DEFAULT 0,
    last_error     TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rag_source_cleanup_available
    ON rag_source_cleanup_queue(available_at);
