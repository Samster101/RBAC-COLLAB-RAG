import asyncio
import re
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
from sqlalchemy.orm import Session
from config import settings
from core.log import get_logger

logger = get_logger(__name__)
_PROVISIONED_SCHEMAS: set[str] = set()
# Serializes schema provisioning so concurrent first-ingest jobs for a new
# workspace can't race: one job must finish committing the CREATE TABLE DDL
# before any other job marks the schema provisioned and starts using it.
_PROVISION_LOCK = asyncio.Lock()
_WORKSPACE_SCHEMA_INFO_KEY = "workspace_schema"

_UUID_RE = re.compile(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    re.IGNORECASE,
)


def _safe_schema_name(workspace_id: str) -> str:
    """Return the Postgres schema name for a workspace, validated against SQL injection."""
    if not _UUID_RE.match(workspace_id):
        raise ValueError(f"Invalid workspace_id: {workspace_id!r}")
    return "ws_" + workspace_id.replace("-", "_")


def _workspace_id_from_schema(schema: str) -> str:
    if not schema.startswith("ws_"):
        raise ValueError(f"Invalid workspace schema: {schema!r}")
    candidate = schema[3:].replace("_", "-")
    if not _UUID_RE.match(candidate):
        raise ValueError(f"Invalid workspace schema: {schema!r}")
    return candidate


class WorkspaceSession(Session):
    """Synchronous session used internally by workspace-aware async sessions."""


@event.listens_for(WorkspaceSession, "after_begin")
def _set_workspace_search_path(session, transaction, connection) -> None:
    """Apply tenant scope whenever a session checks out a connection.

    A commit releases an AsyncSession's connection back to the pool. Applying the
    search path only once therefore allows later transactions to run against the
    default public schema. SET LOCAL makes the scope transaction-specific and the
    after_begin hook reapplies it after every commit or connection change.
    """
    schema = session.info.get(_WORKSPACE_SCHEMA_INFO_KEY)
    if schema is not None:
        connection.execute(text(f"SET LOCAL search_path TO {schema}, public"))


class WorkspaceAsyncSession(AsyncSession):
    sync_session_class = WorkspaceSession


async def ensure_workspace_schema(db: AsyncSession, workspace_id: str) -> str:
    """Create the workspace-specific RAG schema and tables if they do not exist.

    Provisioning runs in its own committed transaction (separate from the caller's
    session) under a process-wide lock. The schema is only marked provisioned after
    that commit completes, so a concurrent job can never observe the schema as ready
    while its DDL is still uncommitted and invisible under READ COMMITTED.
    """
    schema = _safe_schema_name(workspace_id)
    if schema in _PROVISIONED_SCHEMAS:
        return schema

    dim = settings.EMBEDDING_DIM
    # asyncpg runs every statement through the extended (prepared) protocol, which
    # accepts only one command per call. Each DDL statement must be executed on its own.
    statements = [
        f"CREATE SCHEMA IF NOT EXISTS {schema}",
        f"""
        CREATE TABLE IF NOT EXISTS {schema}.rag_documents (
            id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            workspace_id    UUID NOT NULL,
            space_id        UUID,
            docmost_page_id UUID,
            title           TEXT NOT NULL,
            source_type     VARCHAR(32) NOT NULL,
            storage_key     TEXT,
            storage_bucket  TEXT,
            status          VARCHAR(32) NOT NULL DEFAULT 'pending',
            error_message   TEXT,
            created_by      UUID,
            created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            metadata        JSONB NOT NULL DEFAULT '{{}}'
        )""",
        f"""
        CREATE INDEX IF NOT EXISTS idx_rag_documents_workspace_{schema}
            ON {schema}.rag_documents(workspace_id)""",
        f"""
        CREATE TABLE IF NOT EXISTS {schema}.rag_chunks (
            id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            document_id     UUID NOT NULL
                                REFERENCES {schema}.rag_documents(id) ON DELETE CASCADE,
            chunk_index     INTEGER NOT NULL,
            content         TEXT NOT NULL,
            embedding       VECTOR({dim}),
            fts_vector      TSVECTOR,
            section_path    TEXT[] NOT NULL DEFAULT '{{}}',
            page_number     INTEGER,
            start_char      INTEGER,
            end_char        INTEGER,
            token_count     INTEGER,
            is_parent       BOOLEAN NOT NULL DEFAULT FALSE,
            parent_chunk_id UUID REFERENCES {schema}.rag_chunks(id) ON DELETE SET NULL,
            metadata        JSONB NOT NULL DEFAULT '{{}}'
        )""",
        f"""
        CREATE INDEX IF NOT EXISTS idx_rag_chunks_document_id_{schema}
            ON {schema}.rag_chunks(document_id)""",
        f"""
        CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_{schema}
            ON {schema}.rag_chunks USING hnsw (embedding vector_cosine_ops)
            WITH (m = 16, ef_construction = 64)""",
        f"""
        CREATE INDEX IF NOT EXISTS idx_rag_chunks_fts_{schema}
            ON {schema}.rag_chunks USING gin(fts_vector)""",
        f"""
        CREATE TABLE IF NOT EXISTS {schema}.rag_document_access (
            document_id UUID NOT NULL
                            REFERENCES {schema}.rag_documents(id) ON DELETE CASCADE,
            space_id    UUID NOT NULL,
            PRIMARY KEY (document_id, space_id)
        )""",
        f"""
        CREATE INDEX IF NOT EXISTS idx_rag_doc_access_space_{schema}
            ON {schema}.rag_document_access(space_id)""",
        f"""
        CREATE TABLE IF NOT EXISTS {schema}.rag_jobs (
            id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            document_id   UUID NOT NULL
                              REFERENCES {schema}.rag_documents(id) ON DELETE CASCADE,
            job_type      VARCHAR(32) NOT NULL,
            status        VARCHAR(32) NOT NULL DEFAULT 'queued',
            started_at    TIMESTAMPTZ,
            completed_at  TIMESTAMPTZ,
            error         TEXT,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            attempt_count INTEGER NOT NULL DEFAULT 0,
            max_attempts  INTEGER NOT NULL DEFAULT 5,
            next_retry_at TIMESTAMPTZ,
            heartbeat_at  TIMESTAMPTZ
        )""",
        f"""
        CREATE INDEX IF NOT EXISTS idx_rag_jobs_document_{schema}
            ON {schema}.rag_jobs(document_id, status)""",
    ]
    async with _PROVISION_LOCK:
        # Re-check now that we hold the lock: another job may have provisioned
        # this schema while we were waiting.
        if schema in _PROVISIONED_SCHEMAS:
            return schema

        # Provision in a dedicated transaction, separate from the caller's session,
        # so the DDL is committed before any other job can use the schema.
        async with engine.begin() as conn:
            for stmt in statements:
                await conn.execute(text(stmt))

        # Mark provisioned only after the commit above has completed.
        _PROVISIONED_SCHEMAS.add(schema)

    return schema


async def ensure_dispatch_table() -> None:
    """Create the shared public worker tables if they do not exist.

    Mirrors ensure_workspace_schema's self-healing behaviour for tables that live
    in the public schema, so a stale DB volume (where db/init.sql never re-ran)
    does not crash the worker on startup.
    """
    statements = [
        """
        CREATE TABLE IF NOT EXISTS public.rag_job_queue (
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
        )""",
        """
        CREATE INDEX IF NOT EXISTS idx_rag_job_queue_status
            ON public.rag_job_queue(status, next_retry_at)
            WHERE status = 'queued'""",
        """
        CREATE TABLE IF NOT EXISTS public.rag_source_cleanup_queue (
            storage_key    TEXT PRIMARY KEY,
            workspace_id   UUID NOT NULL,
            document_id    UUID NOT NULL,
            available_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            attempt_count  INTEGER NOT NULL DEFAULT 0,
            last_error     TEXT,
            created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )""",
        """
        CREATE INDEX IF NOT EXISTS idx_rag_source_cleanup_available
            ON public.rag_source_cleanup_queue(available_at)""",
    ]
    async with engine.begin() as conn:
        for stmt in statements:
            await conn.execute(text(stmt))
    logger.info("worker tables ready | dispatch and source cleanup queues")


async def set_workspace_schema(db: AsyncSession, workspace_id: str) -> None:
    """Scope every transaction on a session to the workspace-specific schema."""
    schema = await ensure_workspace_schema(db, workspace_id)
    db.info[_WORKSPACE_SCHEMA_INFO_KEY] = schema
    if db.in_transaction():
        await db.execute(text(f"SET LOCAL search_path TO {schema}, public"))


async def list_workspace_schemas(conn) -> list[tuple[str, str]]:
    rows = await conn.execute(text("""
        SELECT nspname
        FROM pg_namespace
        WHERE nspname LIKE 'ws\\_%' ESCAPE '\\'
        ORDER BY nspname
    """))
    schemas: list[tuple[str, str]] = []
    for row in rows.fetchall():
        schema = row[0]
        try:
            schemas.append((schema, _workspace_id_from_schema(schema)))
        except ValueError:
            logger.warning("ignoring invalid workspace schema name | schema=%s", schema)
    return schemas


async def list_workspace_schemas_for_session(db: AsyncSession) -> list[tuple[str, str]]:
    rows = await db.execute(text("""
        SELECT nspname
        FROM pg_namespace
        WHERE nspname LIKE 'ws\\_%' ESCAPE '\\'
        ORDER BY nspname
    """))
    schemas: list[tuple[str, str]] = []
    for row in rows.fetchall():
        schema = row[0]
        try:
            schemas.append((schema, _workspace_id_from_schema(schema)))
        except ValueError:
            logger.warning("ignoring invalid workspace schema name | schema=%s", schema)
    return schemas


engine = create_async_engine(
    settings.DATABASE_URL,
    echo=False,
    pool_size=5,
    max_overflow=10,
    pool_pre_ping=True,
    pool_timeout=10,
    pool_recycle=300,
    connect_args={
        "timeout": 5,           # asyncpg: fail fast if TCP connect hangs
        "command_timeout": 30,  # asyncpg: query-level timeout so DB ops don't hang silently
    },
)

SessionLocal = async_sessionmaker(engine, class_=WorkspaceAsyncSession, expire_on_commit=False)


async def get_db() -> AsyncSession:
    async with SessionLocal() as session:
        yield session


async def check_db_connection() -> bool:
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        return True
    except Exception:
        return False


class EmbeddingDimensionMismatch(RuntimeError):
    """Raised when a workspace's stored vector dimension differs from the configured one."""


async def _embedding_dimension_mismatches(conn) -> list[tuple[str, str, int]]:
    """Return (schema, workspace_id, current_dim) for every schema whose embedding
    column dimension differs from the configured EMBEDDING_DIM."""
    expected_dim = settings.EMBEDDING_DIM
    mismatches: list[tuple[str, str, int]] = []
    schemas = await list_workspace_schemas(conn)
    for schema, workspace_id in schemas:
        current_dim = await conn.scalar(text(f"""
            SELECT a.atttypmod
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = :schema
              AND c.relname = 'rag_chunks'
              AND a.attname = 'embedding'
              AND NOT a.attisdropped
        """), {"schema": schema})
        if current_dim not in (None, expected_dim):
            mismatches.append((schema, workspace_id, current_dim))
    return mismatches


async def ensure_embedding_dimension() -> None:
    """
    Verify every workspace's pgvector column dimension matches the configured
    embedder, and fail loudly if any does not.

    Changing the embedder dimension invalidates all stored vectors. Rather than
    silently erasing them, this raises so the operator can decide — re-set the
    original embedder, or run an explicit reindex (`python -m db.migrate
    --reindex-embeddings`) that drops and rebuilds the vectors on purpose.
    """
    expected_dim = settings.EMBEDDING_DIM
    async with engine.connect() as conn:
        mismatches = await _embedding_dimension_mismatches(conn)

    if mismatches:
        detail = ", ".join(
            f"{workspace_id} (db={current_dim})" for _schema, workspace_id, current_dim in mismatches
        )
        raise EmbeddingDimensionMismatch(
            f"Embedding dimension mismatch (configured={expected_dim}) for "
            f"{len(mismatches)} workspace(s): {detail}. Vectors are NOT erased "
            f"automatically. Either restore the original embedder, or run "
            f"`python -m db.migrate --reindex-embeddings` to drop and rebuild them."
        )

    logger.info("embedding dimensions verified | dimension=%s", expected_dim)


async def reindex_embedding_dimension() -> None:
    """
    Explicit, destructive realignment of every workspace's embedding column to
    the configured dimension. Drops the HNSW index, clears existing vectors, and
    rebuilds the column + index. Only ever invoked by the migration CLI.
    """
    expected_dim = settings.EMBEDDING_DIM
    async with engine.begin() as conn:
        mismatches = await _embedding_dimension_mismatches(conn)
        for schema, workspace_id, current_dim in mismatches:
            logger.warning(
                "reindex | clearing+rebuilding embeddings | workspace=%s db=%s configured=%s",
                workspace_id, current_dim, expected_dim,
            )
            await conn.execute(text(f"DROP INDEX IF EXISTS {schema}.idx_rag_chunks_embedding_{schema}"))
            await conn.execute(text(f"UPDATE {schema}.rag_chunks SET embedding = NULL WHERE embedding IS NOT NULL"))
            await conn.execute(text(f"""
                ALTER TABLE {schema}.rag_chunks
                ALTER COLUMN embedding TYPE vector({expected_dim})
                USING NULL::vector({expected_dim})
            """))
            await conn.execute(text(f"""
                CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_{schema}
                ON {schema}.rag_chunks USING hnsw (embedding vector_cosine_ops)
                WITH (m = 16, ef_construction = 64)
            """))
        logger.info(
            "reindex | embedding columns rebuilt | rebuilt=%d dimension=%s; affected pages must be re-synced",
            len(mismatches), expected_dim,
        )
