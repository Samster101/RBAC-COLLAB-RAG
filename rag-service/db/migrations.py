"""Lightweight runtime migration helpers (ADD COLUMN IF NOT EXISTS style)."""
from sqlalchemy import text
from core.log import get_logger
from db.connection import list_workspace_schemas

logger = get_logger(__name__)


async def ensure_job_queue_columns(engine) -> None:
    """Add queue-tracking columns to rag_jobs if they were added after initial schema creation."""
    cols = [
        ("attempt_count", "INTEGER NOT NULL DEFAULT 0"),
        ("max_attempts",  "INTEGER NOT NULL DEFAULT 5"),
        ("next_retry_at", "TIMESTAMPTZ"),
        ("heartbeat_at",  "TIMESTAMPTZ"),
    ]
    async with engine.begin() as conn:
        schemas = await list_workspace_schemas(conn)
        for schema, _workspace_id in schemas:
            for col, definition in cols:
                await conn.execute(text(
                    f"ALTER TABLE {schema}.rag_jobs ADD COLUMN IF NOT EXISTS {col} {definition}"
                ))
    logger.info("db migrations | rag_jobs queue columns ensured | schemas=%d", len(schemas))
