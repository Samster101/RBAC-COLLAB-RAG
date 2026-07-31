"""
Ingest pipeline orchestrator.

Public API:
  ingest_pdf()         — synchronous single-file path (used by /ingest/pdf)
  enqueue_pdf_ingest() — upload + create queued rows (used by /ingest/pdf/batch)
  _persist_ingest()    — parse/chunk/embed/store chunks; no status updates (used by worker)
"""
import asyncio
import time
import uuid
from datetime import datetime, timezone

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from config import settings
from core.log import get_logger
from core.pipeline.parser import parse_pdf
from core.pipeline.chunker import chunk_document
from db.models import RagDocument, RagChunk, RagJob, RagDocumentAccess
from adapters.storage.base import BaseStorageAdapter
from adapters.embedder.base import BaseEmbedder
from adapters.embedder.errors import EmbeddingProviderError

logger = get_logger(__name__)

EMBED_BATCH_SIZE = 32
SOURCE_DELETE_ATTEMPTS = 3


async def register_source_cleanup(
    db: AsyncSession,
    *,
    workspace_id: str,
    doc_id: str,
    storage_key: str,
    grace_seconds: float = 0,
) -> None:
    """Durably record that an uploaded source must eventually be deleted."""
    await db.execute(text("""
        INSERT INTO public.rag_source_cleanup_queue
            (storage_key, workspace_id, document_id, available_at)
        VALUES (:storage_key, :workspace_id, :doc_id,
                now() + make_interval(secs => :grace_seconds))
        ON CONFLICT (storage_key) DO UPDATE
        SET available_at = LEAST(
                public.rag_source_cleanup_queue.available_at,
                EXCLUDED.available_at
            ),
            updated_at = now()
    """), {
        "storage_key": storage_key,
        "workspace_id": workspace_id,
        "doc_id": doc_id,
        "grace_seconds": grace_seconds,
    })
    await db.commit()


async def delete_ingest_source(
    db: AsyncSession,
    storage: BaseStorageAdapter,
    *,
    workspace_id: str,
    doc_id: str,
    storage_key: str,
) -> None:
    """Delete an ingested source object and remove its DB pointer.

    Object deletion happens before clearing the pointer so a transient storage
    failure remains recoverable. Deletes are idempotent and retried locally.
    """
    # Persist the cleanup intent first. If this write fails, an intent created
    # before upload may already exist, and immediate deletion is still useful.
    try:
        await register_source_cleanup(
            db,
            workspace_id=workspace_id,
            doc_id=doc_id,
            storage_key=storage_key,
        )
    except Exception as exc:
        await db.rollback()
        logger.warning(
            "source cleanup | could not register retry | doc=%s key=%s error=%s",
            doc_id, storage_key, exc,
        )

    last_error: Exception | None = None
    for attempt in range(1, SOURCE_DELETE_ATTEMPTS + 1):
        try:
            await storage.delete(storage_key)
            await db.execute(text("""
                UPDATE rag_documents
                SET storage_key = NULL, storage_bucket = NULL, updated_at = now()
                WHERE id = :did AND storage_key = :storage_key
            """), {"did": doc_id, "storage_key": storage_key})
            await db.execute(text("""
                DELETE FROM public.rag_source_cleanup_queue
                WHERE storage_key = :storage_key
            """), {"storage_key": storage_key})
            await db.commit()
            logger.info("source cleanup | deleted | doc=%s key=%s", doc_id, storage_key)
            return
        except Exception as exc:
            last_error = exc
            await db.rollback()
            logger.warning(
                "source cleanup | failed | doc=%s key=%s attempt=%d/%d error=%s",
                doc_id, storage_key, attempt, SOURCE_DELETE_ATTEMPTS, exc,
            )
            if attempt < SOURCE_DELETE_ATTEMPTS:
                await asyncio.sleep(2 ** (attempt - 1))

    raise RuntimeError(
        f"Failed to delete ingest source after {SOURCE_DELETE_ATTEMPTS} attempts: {storage_key}"
    ) from last_error


async def complete_ingest(
    db: AsyncSession,
    *,
    doc_id: str,
    job_id: str,
    replace_document_id: str | None = None,
    workspace_id: str | None = None,
) -> None:
    if replace_document_id and replace_document_id != doc_id:
        if not workspace_id:
            raise ValueError("workspace_id is required when replacing a document")
        # Keep the old document searchable until every replacement stage has
        # succeeded. This delete and the ready transition commit together, so
        # retrieval never observes both successful versions from this request.
        await db.execute(text(
            "DELETE FROM rag_documents WHERE id=:old_did AND workspace_id=:wid"
        ), {"old_did": replace_document_id, "wid": workspace_id})
    await db.execute(text(
        "UPDATE rag_documents SET status='ready', updated_at=now() WHERE id=:did"
    ), {"did": doc_id})
    await db.execute(text(
        "UPDATE rag_jobs SET status='done', completed_at=now() WHERE id=:jid"
    ), {"jid": job_id})
    await db.execute(text(
        "UPDATE public.rag_job_queue SET status='done', completed_at=now() WHERE id=:jid"
    ), {"jid": job_id})
    await db.commit()


async def fail_ingest(
    db: AsyncSession,
    *,
    doc_id: str,
    job_id: str,
    error: str,
) -> None:
    await db.rollback()
    # Chunks may have been committed before a downstream Docmost stage failed.
    # Remove them so failed documents cannot leak into retrieval results.
    await db.execute(text(
        "DELETE FROM rag_chunks WHERE document_id = :did"
    ), {"did": doc_id})
    await db.execute(text(
        "UPDATE rag_documents SET status='error', error_message=:msg, updated_at=now() WHERE id=:did"
    ), {"did": doc_id, "msg": error})
    await db.execute(text(
        "UPDATE rag_jobs SET status='failed', error=:msg, completed_at=now() WHERE id=:jid"
    ), {"jid": job_id, "msg": error})
    await db.execute(text(
        "UPDATE public.rag_job_queue SET status='failed', error=:msg, completed_at=now() WHERE id=:jid"
    ), {"jid": job_id, "msg": error})
    await db.commit()


async def ingest_pdf(
    db: AsyncSession,
    storage: BaseStorageAdapter,
    embedder: BaseEmbedder,
    *,
    pdf_data: bytes,
    filename: str,
    workspace_id: str,
    space_id: str | None,
    created_by: str | None,
    title: str | None = None,
) -> dict:
    """
    Full synchronous ingestion pipeline for a single PDF.
    Upload → create rows (status=processing) → parse/chunk/embed → persist → return stats.
    """
    t_start = time.monotonic()
    doc_id = str(uuid.uuid4())
    job_id = str(uuid.uuid4())
    storage_key = f"pdfs/{doc_id}/{filename}"

    logger.info(
        "ingest_pdf | start | file=%r size=%d workspace=%s doc=%s",
        filename, len(pdf_data), workspace_id, doc_id,
    )

    await register_source_cleanup(
        db,
        workspace_id=workspace_id,
        doc_id=doc_id,
        storage_key=storage_key,
        grace_seconds=settings.INGEST_SOURCE_CLEANUP_GRACE_SECONDS,
    )
    try:
        await storage.upload(storage_key, pdf_data, content_type="application/pdf")
    except Exception:
        await db.rollback()
        try:
            await delete_ingest_source(
                db,
                storage,
                workspace_id=workspace_id,
                doc_id=doc_id,
                storage_key=storage_key,
            )
        except Exception as cleanup_exc:
            logger.error(
                "ingest_pdf | upload cleanup deferred | doc=%s key=%s error=%s",
                doc_id, storage_key, cleanup_exc,
            )
        raise
    logger.debug("ingest_pdf | stored | key=%s", storage_key)

    try:
        doc = RagDocument(
            id=uuid.UUID(doc_id),
            workspace_id=uuid.UUID(workspace_id),
            space_id=uuid.UUID(space_id) if space_id else None,
            title=title or filename,
            source_type="pdf_upload",
            storage_key=storage_key,
            storage_bucket=settings.STORAGE_BUCKET,
            status="processing",
            created_by=uuid.UUID(created_by) if created_by else None,
            metadata_={"original_filename": filename},
        )
        job = RagJob(
            id=uuid.UUID(job_id),
            document_id=uuid.UUID(doc_id),
            job_type="ingest",
            status="running",
            started_at=datetime.now(timezone.utc),
            max_attempts=settings.INGEST_JOB_MAX_ATTEMPTS,
        )
        db.add(doc)
        db.add(job)
        if space_id:
            db.add(RagDocumentAccess(
                document_id=uuid.UUID(doc_id),
                space_id=uuid.UUID(space_id),
            ))
        await db.execute(text("""
            INSERT INTO public.rag_job_queue
                (id, workspace_id, document_id, job_type, status, max_attempts, started_at, created_at)
            VALUES (:jid, :wid, :did, 'ingest', 'running', :max_att, now(), now())
        """), {"jid": job_id, "wid": workspace_id, "did": doc_id, "max_att": settings.INGEST_JOB_MAX_ATTEMPTS})
        await db.execute(text("""
            DELETE FROM public.rag_source_cleanup_queue WHERE storage_key = :storage_key
        """), {"storage_key": storage_key})
        await db.commit()
    except Exception:
        await db.rollback()
        try:
            await delete_ingest_source(
                db,
                storage,
                workspace_id=workspace_id,
                doc_id=doc_id,
                storage_key=storage_key,
            )
        except Exception as cleanup_exc:
            logger.error(
                "ingest_pdf | database failure cleanup deferred | doc=%s key=%s error=%s",
                doc_id, storage_key, cleanup_exc,
            )
        raise

    try:
        stats = await _persist_ingest(db, embedder, pdf_data=pdf_data, doc_id=doc_id, job_id=job_id)

        # Commit chunks, but leave lifecycle status as processing/running. The
        # endpoint may still need to build and link a Docmost page.
        await db.commit()

        elapsed = time.monotonic() - t_start
        logger.info(
            "ingest_pdf | rag stage done | doc=%s job=%s chunks=%d parents=%d pages=%d total=%.2fs",
            doc_id, job_id, stats["chunk_count"], stats["parent_count"], stats["page_count"], elapsed,
        )
        return {
            **stats,
            "document_id": doc_id,
            "job_id": job_id,
            "storage_key": storage_key,
        }

    except Exception as exc:
        elapsed = time.monotonic() - t_start
        if isinstance(exc, EmbeddingProviderError):
            logger.error(
                "ingest_pdf | failed | doc=%s elapsed=%.2fs provider_error=%s retryable=%s",
                doc_id, elapsed, exc, exc.retryable,
            )
        else:
            logger.error("ingest_pdf | failed | doc=%s elapsed=%.2fs error=%s", doc_id, elapsed, exc, exc_info=True)
        await fail_ingest(db, doc_id=doc_id, job_id=job_id, error=str(exc))
        try:
            await delete_ingest_source(
                db, storage, workspace_id=workspace_id, doc_id=doc_id,
                storage_key=storage_key,
            )
        except Exception as cleanup_exc:
            logger.error(
                "ingest_pdf | terminal source cleanup failed | doc=%s key=%s error=%s",
                doc_id, storage_key, cleanup_exc,
            )
        raise


async def enqueue_pdf_ingest(
    db: AsyncSession,
    storage: BaseStorageAdapter,
    *,
    pdf_data: bytes,
    filename: str,
    workspace_id: str,
    space_id: str | None,
    created_by: str | None,
    title: str | None = None,
    batch_id: str | None = None,
    build_page: bool = False,
    parent_page_id: str | None = None,
    fs_node_id: str | None = None,
) -> dict:
    """
    Upload PDF to object storage and create queued document+job rows.
    Does NOT process the file — the queue worker picks it up asynchronously.
    Returns {document_id, job_id, filename}.
    """
    doc_id = str(uuid.uuid4())
    job_id = str(uuid.uuid4())
    storage_key = f"pdfs/{doc_id}/{filename}"

    logger.info(
        "enqueue_pdf | file=%r size=%d workspace=%s doc=%s batch=%s",
        filename, len(pdf_data), workspace_id, doc_id, batch_id,
    )

    await register_source_cleanup(
        db,
        workspace_id=workspace_id,
        doc_id=doc_id,
        storage_key=storage_key,
        grace_seconds=settings.INGEST_SOURCE_CLEANUP_GRACE_SECONDS,
    )
    try:
        await storage.upload(storage_key, pdf_data, content_type="application/pdf")
    except Exception:
        await db.rollback()
        try:
            await delete_ingest_source(
                db,
                storage,
                workspace_id=workspace_id,
                doc_id=doc_id,
                storage_key=storage_key,
            )
        except Exception as cleanup_exc:
            logger.error(
                "enqueue_pdf | upload cleanup deferred | doc=%s key=%s error=%s",
                doc_id, storage_key, cleanup_exc,
            )
        raise

    try:
        doc = RagDocument(
            id=uuid.UUID(doc_id),
            workspace_id=uuid.UUID(workspace_id),
            space_id=uuid.UUID(space_id) if space_id else None,
            title=title or filename,
            source_type="pdf_upload",
            storage_key=storage_key,
            storage_bucket=settings.STORAGE_BUCKET,
            status="pending",
            created_by=uuid.UUID(created_by) if created_by else None,
            metadata_={
                "original_filename": filename,
                "batch_id": batch_id,
                "build_page": build_page,
                "parent_page_id": parent_page_id,
                "fs_node_id": fs_node_id,
            },
        )
        job = RagJob(
            id=uuid.UUID(job_id),
            document_id=uuid.UUID(doc_id),
            job_type="ingest",
            status="queued",
            max_attempts=settings.INGEST_JOB_MAX_ATTEMPTS,
        )
        db.add(doc)
        db.add(job)
        if space_id:
            db.add(RagDocumentAccess(
                document_id=uuid.UUID(doc_id),
                space_id=uuid.UUID(space_id),
            ))
        await db.execute(text("""
            INSERT INTO public.rag_job_queue
                (id, workspace_id, document_id, job_type, status, max_attempts, created_at)
            VALUES (:jid, :wid, :did, 'ingest', 'queued', :max_att, now())
        """), {"jid": job_id, "wid": workspace_id, "did": doc_id, "max_att": settings.INGEST_JOB_MAX_ATTEMPTS})
        await db.execute(text("""
            DELETE FROM public.rag_source_cleanup_queue WHERE storage_key = :storage_key
        """), {"storage_key": storage_key})
        await db.commit()
    except Exception:
        await db.rollback()
        try:
            await delete_ingest_source(
                db,
                storage,
                workspace_id=workspace_id,
                doc_id=doc_id,
                storage_key=storage_key,
            )
        except Exception as cleanup_exc:
            logger.error(
                "enqueue_pdf | database failure cleanup deferred | doc=%s key=%s error=%s",
                doc_id, storage_key, cleanup_exc,
            )
        raise

    logger.info("enqueue_pdf | queued | doc=%s job=%s", doc_id, job_id)
    return {
        "document_id": doc_id,
        "job_id": job_id,
        "filename": filename,
        "storage_key": storage_key,
    }


async def _persist_ingest(
    db: AsyncSession,
    embedder: BaseEmbedder,
    *,
    pdf_data: bytes,
    doc_id: str,
    job_id: str,
) -> dict:
    """
    Parse → chunk → embed → write chunks + FTS.
    Does NOT update document/job status — caller is responsible.
    Raises on any failure (caller should rollback).
    """
    t0 = time.monotonic()

    # A prior attempt may have committed chunks before a later stage (for
    # example Docmost page creation) failed. Rebuild them idempotently.
    await db.execute(text(
        "DELETE FROM rag_chunks WHERE document_id = :doc_id"
    ), {"doc_id": doc_id})

    parsed = parse_pdf(pdf_data, doc_id)
    logger.info("_persist_ingest | parsed | doc=%s pages=%d blocks=%d elapsed=%.2fs",
                doc_id, parsed.page_count, len(parsed.blocks), time.monotonic() - t0)

    raw_chunks = chunk_document(parsed)
    small_chunks = [c for c in raw_chunks if not c.is_parent]
    parent_chunks = [c for c in raw_chunks if c.is_parent]
    logger.info("_persist_ingest | chunked | doc=%s parents=%d small=%d elapsed=%.2fs",
                doc_id, len(parent_chunks), len(small_chunks), time.monotonic() - t0)

    texts = [c.content for c in small_chunks]
    embeddings: list[list[float]] = []
    total_batches = max(1, (len(texts) + EMBED_BATCH_SIZE - 1) // EMBED_BATCH_SIZE)
    for i in range(0, len(texts), EMBED_BATCH_SIZE):
        batch_num = i // EMBED_BATCH_SIZE + 1
        logger.debug("_persist_ingest | embedding batch %d/%d | doc=%s", batch_num, total_batches, doc_id)
        embeddings.extend(await embedder.embed(texts[i: i + EMBED_BATCH_SIZE]))
    logger.info("_persist_ingest | embedded | doc=%s chunks=%d elapsed=%.2fs",
                doc_id, len(embeddings), time.monotonic() - t0)

    parent_db_ids: dict[int, uuid.UUID] = {}
    for idx, chunk in enumerate(parent_chunks):
        chunk_id = uuid.uuid4()
        parent_db_ids[idx] = chunk_id
        db.add(RagChunk(
            id=chunk_id,
            document_id=uuid.UUID(doc_id),
            chunk_index=chunk.metadata.get("chunk_index", idx),
            content=chunk.content,
            section_path=chunk.section_path,
            page_number=chunk.page_number,
            start_char=chunk.start_char,
            end_char=chunk.end_char,
            token_count=chunk.token_count,
            is_parent=True,
            metadata_=chunk.metadata,
        ))
    await db.flush()

    parent_path_to_id: dict[str, uuid.UUID] = {
        "|".join(chunk.section_path): parent_db_ids[idx]
        for idx, chunk in enumerate(parent_chunks)
    }

    for i, chunk in enumerate(small_chunks):
        parent_db_id = parent_path_to_id.get("|".join(chunk.section_path))
        db.add(RagChunk(
            id=uuid.uuid4(),
            document_id=uuid.UUID(doc_id),
            chunk_index=chunk.metadata.get("chunk_index", len(parent_chunks) + i),
            content=chunk.content,
            embedding=embeddings[i] if i < len(embeddings) else None,
            section_path=chunk.section_path,
            page_number=chunk.page_number,
            start_char=chunk.start_char,
            end_char=chunk.end_char,
            token_count=chunk.token_count,
            is_parent=False,
            parent_chunk_id=parent_db_id,
            metadata_=chunk.metadata,
        ))

    await db.flush()
    await db.execute(text("""
        UPDATE rag_chunks
        SET fts_vector = to_tsvector('english', content)
        WHERE document_id = :doc_id AND fts_vector IS NULL
    """), {"doc_id": doc_id})

    logger.info("_persist_ingest | chunks persisted | doc=%s total=%.2fs", doc_id, time.monotonic() - t0)
    return {
        "chunk_count": len(small_chunks),
        "parent_count": len(parent_chunks),
        "page_count": parsed.page_count,
    }
