"""Idempotent RAG schema migration command.

Run before deploying a new release (mirrors the Docmost pre-deploy migration job):

    python -m db.migrate                     # safe, no data loss
    python -m db.migrate --reindex-embeddings  # ALSO rebuild mismatched vectors

By default this only applies additive, idempotent repairs across every existing
`ws_*` workspace schema (the shared dispatch table and any missing job-queue
columns). It never touches stored vectors.

`--reindex-embeddings` is destructive: it drops and rebuilds the embedding column
for any workspace whose dimension differs from the configured embedder, clearing
those vectors. Affected pages must be re-synced afterwards.
"""
import argparse
import asyncio

from core.log import setup_logging, get_logger
from db.connection import (
    engine,
    ensure_dispatch_table,
    ensure_embedding_dimension,
    reindex_embedding_dimension,
)
from db.migrations import ensure_job_queue_columns

logger = get_logger(__name__)


async def _run(reindex: bool) -> None:
    await ensure_dispatch_table()
    await ensure_job_queue_columns(engine)

    if reindex:
        await reindex_embedding_dimension()
    else:
        # Verify dimensions; raises EmbeddingDimensionMismatch if a reindex is needed.
        await ensure_embedding_dimension()

    await engine.dispose()
    logger.info("rag migrations complete | reindex=%s", reindex)


def main() -> None:
    setup_logging()
    parser = argparse.ArgumentParser(description="Run RAG schema migrations")
    parser.add_argument(
        "--reindex-embeddings",
        action="store_true",
        help="Drop and rebuild embedding columns whose dimension does not match "
        "the configured embedder (clears those vectors).",
    )
    args = parser.parse_args()
    asyncio.run(_run(args.reindex_embeddings))


if __name__ == "__main__":
    main()
