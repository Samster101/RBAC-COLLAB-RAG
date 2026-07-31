import asyncio
import hashlib
import time
import uuid
from fastapi import APIRouter, UploadFile, File, Form, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import text

from db.connection import get_db, set_workspace_schema, SessionLocal
from api.schemas import IngestResponse, JobStatusResponse, BatchIngestResponse, BatchIngestItem, DeletePageResponse, DeleteSpaceResponse
from core.pipeline.ingest import (
    complete_ingest,
    delete_ingest_source,
    enqueue_pdf_ingest,
    fail_ingest,
    ingest_pdf,
)
from core.log import get_logger
from config import settings
from core.workspace_config import get_workspace_embedder, resolve_workspace_config

logger = get_logger(__name__)

router = APIRouter(prefix="/ingest", tags=["ingest"])

# Per-page asyncio locks to serialize concurrent page-sync calls.
# Without this, two syncs for the same page can interleave: sync B's DELETE
# removes the rag_document that sync A just inserted, causing an FK violation
# when sync A tries to insert rag_chunks.
_page_sync_locks: dict[str, asyncio.Lock] = {}


def _get_storage():
    if settings.STORAGE_BACKEND == "minio":
        from adapters.storage.minio_adapter import MinIOAdapter
        return MinIOAdapter(
            settings.STORAGE_ENDPOINT,
            settings.STORAGE_ACCESS_KEY,
            settings.STORAGE_SECRET_KEY,
            settings.STORAGE_BUCKET,
        )
    if settings.STORAGE_BACKEND == "s3":
        from adapters.storage.s3_adapter import S3Adapter
        return S3Adapter(settings.STORAGE_BUCKET, settings.AWS_REGION)
    raise RuntimeError(f"Unsupported STORAGE_BACKEND={settings.STORAGE_BACKEND!r}")


# Lazy singleton — created once on first request
_storage = None


def get_storage():
    global _storage
    if _storage is None:
        _storage = _get_storage()
    return _storage


@router.post("/pdf", response_model=IngestResponse)
async def ingest_pdf_endpoint(
    file: UploadFile = File(...),
    workspace_id: str = Form(...),
    space_id: str = Form(None),
    title: str = Form(None),
    created_by: str = Form(None),
    build_page: str = Form("false"),
    parent_page_id: str = Form(None),
    node_type: str = Form("pdf"),
    fs_node_id: str = Form(None),
    update_page_id: str = Form(None),
    replace_document_id: str = Form(None),
    db: AsyncSession = Depends(get_db),
):
    """
    Upload a PDF for ingestion.
    Parses, chunks, embeds, and stores the document + chunks in Postgres.
    If build_page=true, also creates a Docmost page from the PDF content via the doc agent.
    Returns document_id and job_id for status polling.
    """
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are accepted")
    if build_page.lower() == "true" and (not space_id or not created_by):
        raise HTTPException(
            status_code=400,
            detail="space_id and created_by are required when build_page=true",
        )
    if fs_node_id and not settings.DOCMOST_INTERNAL_TOKEN:
        raise HTTPException(
            status_code=503,
            detail={
                "message": "DOCMOST_INTERNAL_TOKEN is required for scaffold ingestion",
                "retryable": False,
            },
        )

    data = await file.read()
    if len(data) == 0:
        raise HTTPException(status_code=400, detail="File is empty")
    if len(data) > settings.MAX_PDF_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File exceeds the {settings.MAX_PDF_BYTES // (1024 * 1024)} MiB per-file limit",
        )

    await set_workspace_schema(db, workspace_id)

    logger.info(
        "pdf upload | file=%r size=%d workspace=%s space=%s build_page=%s",
        file.filename, len(data), workspace_id, space_id, build_page,
    )

    result = None
    try:
        result = await ingest_pdf(
            db,
            get_storage(),
            await get_workspace_embedder(db, workspace_id),
            pdf_data=data,
            filename=file.filename,
            workspace_id=workspace_id,
            space_id=space_id,
            created_by=created_by,
            title=title,
        )
        # Page creation is part of ingestion, not fire-and-forget work. The
        # caller must not observe success until both systems have finished.
        if build_page.lower() == "true" and space_id:
            await _run_doc_agent(
                pdf_data=data,
                filename=file.filename,
                title=title,
                workspace_id=workspace_id,
                created_by=created_by,
                space_id=space_id,
                parent_page_id=parent_page_id,
                document_id=result["document_id"],
                update_page_id=(
                    update_page_id
                    or (parent_page_id if node_type == "page_pdf" else None)
                ),
                fs_node_id=fs_node_id,
            )

        await delete_ingest_source(
            db,
            get_storage(),
            workspace_id=workspace_id,
            doc_id=result["document_id"],
            storage_key=result["storage_key"],
        )
        await complete_ingest(
            db,
            doc_id=result["document_id"],
            job_id=result["job_id"],
            replace_document_id=replace_document_id,
            workspace_id=workspace_id,
        )
    except Exception as exc:
        if result is not None:
            await fail_ingest(
                db,
                doc_id=result["document_id"],
                job_id=result["job_id"],
                error=str(exc),
            )
            # The Docmost copy remains available to BullMQ for its next retry;
            # this per-attempt RAG copy has no further use.
            try:
                await delete_ingest_source(
                    db,
                    get_storage(),
                    workspace_id=workspace_id,
                    doc_id=result["document_id"],
                    storage_key=result["storage_key"],
                )
            except Exception as cleanup_exc:
                logger.error(
                    "pdf upload | terminal source cleanup failed | doc=%s error=%s",
                    result["document_id"], cleanup_exc,
                )
        from adapters.embedder.errors import EmbeddingProviderError

        if isinstance(exc, EmbeddingProviderError):
            raise HTTPException(
                status_code=exc.status_code,
                detail={"message": str(exc), "retryable": exc.retryable},
            ) from exc
        raise

    logger.info(
        "pdf upload | complete | doc=%s job=%s chunks=%d pages=%d",
        result["document_id"], result["job_id"], result["chunk_count"], result["page_count"],
    )

    return IngestResponse(**result)


@router.post("/pdf/batch", response_model=BatchIngestResponse)
async def ingest_pdf_batch(
    files: list[UploadFile] = File(...),
    fs_node_ids: list[str] | None = Form(None),
    workspace_id: str = Form(...),
    space_id: str = Form(None),
    created_by: str = Form(None),
    build_page: str = Form("false"),
    parent_page_id: str = Form(None),
    db: AsyncSession = Depends(get_db),
):
    """
    Upload multiple PDFs for async batch ingestion.
    Files are stored immediately and queued for background processing with
    automatic retries and exponential backoff. Poll /ingest/status/{job_id}
    to track per-file progress.
    """
    if not files:
        raise HTTPException(status_code=400, detail="No files provided")
    if len(files) > settings.INGEST_BATCH_MAX_FILES:
        raise HTTPException(
            status_code=400,
            detail=f"Too many files: {len(files)} > limit {settings.INGEST_BATCH_MAX_FILES}",
        )
    if build_page.lower() == "true" and (not space_id or not created_by):
        raise HTTPException(
            status_code=400,
            detail="space_id and created_by are required when build_page=true",
        )

    await set_workspace_schema(db, workspace_id)

    batch_id = str(uuid.uuid4())
    do_build_page = build_page.lower() == "true"
    items: list[BatchIngestItem] = []

    logger.info(
        "pdf_batch | start | batch=%s files=%d workspace=%s build_page=%s",
        batch_id, len(files), workspace_id, do_build_page,
    )

    from core.queue.worker import enqueue as enqueue_job

    fs_node_ids = fs_node_ids or []

    for index, upload in enumerate(files):
        filename = upload.filename or "unknown.pdf"
        if not filename.lower().endswith(".pdf"):
            items.append(BatchIngestItem(
                filename=filename, status="rejected", error="Only PDF files are accepted"
            ))
            logger.warning("pdf_batch | rejected non-pdf | batch=%s file=%r", batch_id, filename)
            continue

        try:
            data = await upload.read()
            if not data:
                items.append(BatchIngestItem(
                    filename=filename, status="rejected", error="File is empty"
                ))
                logger.warning("pdf_batch | rejected empty | batch=%s file=%r", batch_id, filename)
                continue
            if len(data) > settings.MAX_PDF_BYTES:
                items.append(BatchIngestItem(
                    filename=filename,
                    status="rejected",
                    error=f"File exceeds the {settings.MAX_PDF_BYTES // (1024 * 1024)} MiB per-file limit",
                ))
                logger.warning("pdf_batch | rejected oversize | batch=%s file=%r size=%d", batch_id, filename, len(data))
                continue

            result = await enqueue_pdf_ingest(
                db,
                get_storage(),
                pdf_data=data,
                filename=filename,
                workspace_id=workspace_id,
                space_id=space_id,
                created_by=created_by,
                batch_id=batch_id,
                build_page=do_build_page,
                parent_page_id=parent_page_id,
                fs_node_id=fs_node_ids[index] if index < len(fs_node_ids) else None,
            )
            await enqueue_job(result["job_id"], workspace_id)
            items.append(BatchIngestItem(
                filename=filename,
                status="queued",
                document_id=result["document_id"],
                job_id=result["job_id"],
            ))
        except Exception as exc:
            logger.error(
                "pdf_batch | failed to enqueue | batch=%s file=%r error=%s",
                batch_id, filename, exc, exc_info=True,
            )
            items.append(BatchIngestItem(
                filename=filename, status="rejected", error=f"Server error: {exc}"
            ))

    accepted = sum(1 for i in items if i.status == "queued")
    rejected = sum(1 for i in items if i.status == "rejected")

    logger.info(
        "pdf_batch | done | batch=%s accepted=%d rejected=%d",
        batch_id, accepted, rejected,
    )

    return BatchIngestResponse(
        batch_id=batch_id,
        accepted=accepted,
        rejected=rejected,
        items=items,
    )


async def _run_doc_agent(
    pdf_data: bytes,
    filename: str,
    title: str | None,
    workspace_id: str,
    created_by: str | None,
    space_id: str,
    parent_page_id: str | None,
    document_id: str,
    update_page_id: str | None = None,
    fs_node_id: str | None = None,
) -> str:
    """Background task: PDF → Markdown via LLM → Docmost page.
    If update_page_id is set, updates that existing page instead of creating a child.
    """
    t_start = time.monotonic()
    logger.info("doc_agent | start | doc=%s file=%r workspace=%s update_page=%s", document_id, filename, workspace_id, update_page_id)
    try:
        from core.pipeline.parser import parse_pdf
        from core.agent.doc_builder import build_document_markdown
        from core.agent.page_placer import create_docmost_page, update_docmost_page

        async with SessionLocal() as config_db:
            runtime = await resolve_workspace_config(config_db, workspace_id)

        if settings.LLM_PROVIDER != "openai":
            raise RuntimeError(f"Unsupported LLM_PROVIDER={settings.LLM_PROVIDER!r}")

        openai_keys = runtime.openai_api_keys()
        if not openai_keys:
            raise RuntimeError("OpenAI API key is not configured for this workspace")

        from adapters.llm.openai_adapter import OpenAIAdapter
        llm = OpenAIAdapter(openai_keys[0], runtime.get("LLM_MODEL"))

        parsed = parse_pdf(pdf_data, filename)
        markdown = await build_document_markdown(parsed, llm)
        doc_title = title or parsed.title or filename

        if not created_by:
            raise RuntimeError("created_by is required when build_page=true")

        if update_page_id:
            page_id = await update_docmost_page(
                settings.DOCMOST_BASE_URL,
                settings.DOCMOST_INTERNAL_TOKEN,
                page_id=update_page_id,
                workspace_id=workspace_id,
                actor_user_id=created_by,
                title=doc_title,
                markdown=markdown,
            )
            logger.info(
                "doc_agent | page updated | doc=%s page=%s title=%r elapsed=%.2fs",
                document_id, page_id, doc_title, time.monotonic() - t_start,
            )
        else:
            page_id = await create_docmost_page(
                settings.DOCMOST_BASE_URL,
                settings.DOCMOST_INTERNAL_TOKEN,
                workspace_id=workspace_id,
                actor_user_id=created_by,
                space_id=space_id,
                title=doc_title,
                markdown=markdown,
                parent_page_id=parent_page_id,
            )
            logger.info(
                "doc_agent | page created | doc=%s page=%s title=%r elapsed=%.2fs",
                document_id, page_id, doc_title, time.monotonic() - t_start,
            )

        # Link the rag_document to the created page
        from sqlalchemy import text
        async with SessionLocal() as db:
            await set_workspace_schema(db, workspace_id)
            await db.execute(
                text("UPDATE rag_documents SET docmost_page_id = :pid WHERE id = :did"),
                {"pid": page_id, "did": document_id},
            )
            await db.commit()

        # Callback to NestJS: store docmostPageId on the FsNode so scaffold
        # re-uploads can find and delete the page when the node is removed.
        if fs_node_id and not settings.DOCMOST_INTERNAL_TOKEN:
            raise RuntimeError(
                "DOCMOST_INTERNAL_TOKEN is required to finish scaffold ingestion"
            )
        if fs_node_id:
            import httpx
            async with httpx.AsyncClient(timeout=10.0) as http:
                resp = await http.post(
                    f"{settings.DOCMOST_BASE_URL.rstrip('/')}/api/internal/fs/nodes/link-page",
                    json={
                        "nodeId": fs_node_id,
                        "workspaceId": workspace_id,
                        "docmostPageId": page_id,
                    },
                    headers={"x-internal-rag-token": settings.DOCMOST_INTERNAL_TOKEN},
                )
                resp.raise_for_status()
                logger.info("doc_agent | link-page callback ok | node=%s page=%s", fs_node_id, page_id)

        return page_id

    except Exception as exc:
        logger.error(
            "doc_agent | failed | doc=%s elapsed=%.2fs error=%s",
            document_id, time.monotonic() - t_start, exc, exc_info=True,
        )
        # Propagate to the synchronous endpoint. Docmost/BullMQ owns bounded
        # retries and terminal rollback for scaffold ingestion.
        raise


@router.post("/page-sync", response_model=IngestResponse)
async def ingest_page_sync(
    content: str = Form(...),
    page_id: str = Form(...),
    workspace_id: str = Form(...),
    space_id: str = Form(None),
    title: str = Form(None),
    db: AsyncSession = Depends(get_db),
):
    """
    Ingest a Docmost page as markdown text (called by NestJS page-sync pipeline).
    Converts text → chunks → embeddings.
    """
    # Serialize syncs before opening the DB transaction; advisory locks below
    # still protect against races across multiple RAG service processes.
    lock = _page_sync_locks.setdefault(page_id, asyncio.Lock())
    try:
        async with lock:
            try:
                return await _ingest_page_sync_locked(
                    content, page_id, workspace_id, space_id, title, db,
                )
            except Exception as exc:
                from adapters.embedder.errors import EmbeddingProviderError

                if isinstance(exc, EmbeddingProviderError):
                    raise HTTPException(
                        status_code=exc.status_code,
                        detail={"message": str(exc), "retryable": exc.retryable},
                    ) from exc
                raise
    finally:
        if not lock.locked():
            _page_sync_locks.pop(page_id, None)


async def _ingest_page_sync_locked(
    content: str,
    page_id: str,
    workspace_id: str,
    space_id: str | None,
    title: str | None,
    db: AsyncSession,
) -> "IngestResponse":
    from core.pipeline.chunker import _estimate_tokens, _split_text, SMALL_CHUNK_TOKENS, OVERLAP_TOKENS
    from db.models import RagDocument, RagChunk, RagJob, RagDocumentAccess
    import uuid
    from datetime import datetime, timezone

    t_start = time.monotonic()
    logger.info(
        "page-sync | start | page=%s title=%r workspace=%s space=%s content_len=%d",
        page_id, title, workspace_id, space_id, len(content),
    )

    content_hash = hashlib.sha256(content.encode()).hexdigest()

    await set_workspace_schema(db, workspace_id)

    # Serialize concurrent syncs for the same page. Without this lock, two
    # requests arriving close together both DELETE then INSERT a rag_document
    # for the same page_id — the second DELETE wipes out the first request's
    # newly created document, causing a FK violation when chunks are inserted.
    lock_row = await db.execute(text("SELECT abs(hashtext(:pid))::bigint"), {"pid": page_id})
    lock_key = lock_row.scalar()
    acquired = await db.scalar(text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": lock_key})
    if not acquired:
        raise HTTPException(status_code=409, detail="Page sync already in progress for this page, retry later")
    logger.info("page-sync | lock acquired | page=%s key=%s", page_id, lock_key)

    doc_id = str(uuid.uuid4())
    job_id = str(uuid.uuid4())

    try:
        # Skip re-chunking and re-embedding if content is identical to what's already indexed.
        # A return inside this try block still triggers the finally (lock release).
        existing = await db.execute(
            text("""
                SELECT rd.id,
                       (SELECT rj.id FROM rag_jobs rj WHERE rj.document_id = rd.id ORDER BY rj.created_at DESC LIMIT 1) AS job_id,
                       (SELECT COUNT(*) FROM rag_chunks rc WHERE rc.document_id = rd.id) AS chunk_count
                FROM rag_documents rd
                WHERE rd.docmost_page_id = :pid
                  AND rd.workspace_id = :wid
                  AND rd.status = 'ready'
                  AND rd.metadata->>'content_hash' = :hash
                LIMIT 1
            """),
            {"pid": page_id, "wid": workspace_id, "hash": content_hash},
        )
        row = existing.fetchone()
        if row:
            logger.info(
                "page-sync | skip (content unchanged) | page=%s doc=%s chunks=%s",
                page_id, row.id, row.chunk_count,
            )
            return IngestResponse(
                document_id=str(row.id),
                job_id=str(row.job_id) if row.job_id else str(uuid.uuid4()),
                chunk_count=row.chunk_count or 0,
                parent_count=0,
                page_count=1,
            )

        logger.info("page-sync | [1/7] delete existing | page=%s", page_id)
        result = await db.execute(
            text("DELETE FROM rag_documents WHERE docmost_page_id = :pid AND workspace_id = :wid"),
            {"pid": page_id, "wid": workspace_id},
        )
        logger.info("page-sync | [1/7] done deleted=%d | page=%s t=%.2fs", result.rowcount, page_id, time.monotonic() - t_start)

        logger.info("page-sync | [2/7] insert doc+job | page=%s", page_id)
        doc = RagDocument(
            id=uuid.UUID(doc_id),
            workspace_id=uuid.UUID(workspace_id),
            space_id=uuid.UUID(space_id) if space_id else None,
            docmost_page_id=uuid.UUID(page_id),
            title=title or f"Page {page_id}",
            source_type="page_sync",
            status="processing",
            metadata_={"page_id": page_id, "content_hash": content_hash},
        )
        job = RagJob(
            id=uuid.UUID(job_id),
            document_id=uuid.UUID(doc_id),
            job_type="sync",
            status="running",
            started_at=datetime.now(timezone.utc),
        )
        db.add(doc)
        db.add(job)
        if space_id:
            db.add(RagDocumentAccess(document_id=uuid.UUID(doc_id), space_id=uuid.UUID(space_id)))
        await db.execute(text("""
            INSERT INTO public.rag_job_queue
                (id, workspace_id, document_id, job_type, status, max_attempts, started_at, created_at)
            VALUES (:jid, :wid, :did, 'sync', 'running', 1, now(), now())
        """), {"jid": job_id, "wid": workspace_id, "did": doc_id})
        await db.flush()
        logger.info("page-sync | [2/7] done | page=%s t=%.2fs", page_id, time.monotonic() - t_start)

        logger.info("page-sync | [3/7] chunking | page=%s", page_id)
        embedder = await get_workspace_embedder(db, workspace_id)
        parts = _split_text(content, SMALL_CHUNK_TOKENS, OVERLAP_TOKENS)
        logger.info("page-sync | [3/7] done chunks=%d | page=%s t=%.2fs", len(parts), page_id, time.monotonic() - t_start)

        t_embed = time.monotonic()
        embeddings = []
        total_batches = max(1, (len(parts) + 31) // 32)
        for i in range(0, len(parts), 32):
            import asyncio as _asyncio
            batch_num = i // 32 + 1
            logger.info("page-sync | [4/7] embedding batch %d/%d | page=%s t=%.2fs", batch_num, total_batches, page_id, time.monotonic() - t_start)
            batch_embeddings = await _asyncio.wait_for(
                embedder.embed(parts[i : i + 32]),
                timeout=45.0,
            )
            embeddings.extend(batch_embeddings)
            logger.info("page-sync | [4/7] batch %d done | page=%s t=%.2fs", batch_num, page_id, time.monotonic() - t_start)
        logger.info(
            "page-sync | [4/7] all embedded | page=%s chunks=%d embed_elapsed=%.2fs",
            page_id, len(embeddings), time.monotonic() - t_embed,
        )

        logger.info("page-sync | [5/7] writing chunks | page=%s count=%d", page_id, len(embeddings))
        for i, (part, emb) in enumerate(zip(parts, embeddings)):
            db.add(RagChunk(
                id=uuid.uuid4(),
                document_id=uuid.UUID(doc_id),
                chunk_index=i,
                content=part,
                embedding=emb,
                section_path=[title or ""],
                token_count=_estimate_tokens(part),
                is_parent=False,
                metadata_={},
            ))
        logger.info("page-sync | [5/7] flushing | page=%s t=%.2fs", page_id, time.monotonic() - t_start)
        await db.flush()
        logger.info("page-sync | [5/7] fts update | page=%s t=%.2fs", page_id, time.monotonic() - t_start)
        await db.execute(text("""
            UPDATE rag_chunks SET fts_vector = to_tsvector('english', content)
            WHERE document_id = :doc_id AND fts_vector IS NULL
        """), {"doc_id": doc_id})
        logger.info("page-sync | [6/7] mark ready | page=%s t=%.2fs", page_id, time.monotonic() - t_start)
        await db.execute(text("UPDATE rag_documents SET status='ready', updated_at=now() WHERE id=:id"), {"id": doc_id})
        await db.execute(text("UPDATE rag_jobs SET status='done', completed_at=now() WHERE id=:id"), {"id": job_id})
        await db.execute(text("UPDATE public.rag_job_queue SET status='done', completed_at=now() WHERE id=:id"), {"id": job_id})
        await db.commit()
        logger.info("page-sync | [6/7] committed | page=%s t=%.2fs", page_id, time.monotonic() - t_start)

        logger.info(
            "page-sync | [7/7] done | page=%s doc=%s job=%s chunks=%d total=%.2fs",
            page_id, doc_id, job_id, len(parts), time.monotonic() - t_start,
        )
        return IngestResponse(document_id=doc_id, job_id=job_id,
                              chunk_count=len(parts), parent_count=0, page_count=1)
    except Exception as exc:
        from adapters.embedder.errors import EmbeddingProviderError

        if isinstance(exc, EmbeddingProviderError):
            logger.error(
                "page-sync | provider failed | page=%s doc=%s elapsed=%.2fs error=%s retryable=%s",
                page_id, doc_id, time.monotonic() - t_start, exc, exc.retryable,
            )
        else:
            logger.error(
                "page-sync | EXCEPTION | page=%s doc=%s elapsed=%.2fs type=%s error=%s",
                page_id, doc_id, time.monotonic() - t_start, type(exc).__name__, exc, exc_info=True,
            )
        logger.info("page-sync | rollback | page=%s", page_id)
        await db.rollback()
        logger.info("page-sync | rollback done, updating status | page=%s", page_id)
        try:
            await db.execute(text("UPDATE rag_documents SET status='error', error_message=:msg, updated_at=now() WHERE id=:id"),
                             {"id": doc_id, "msg": str(exc)})
            await db.execute(text("UPDATE rag_jobs SET status='failed', error=:msg, completed_at=now() WHERE id=:id"),
                             {"id": job_id, "msg": str(exc)})
            await db.execute(text("UPDATE public.rag_job_queue SET status='failed', error=:msg, completed_at=now() WHERE id=:id"),
                             {"id": job_id, "msg": str(exc)})
            await db.commit()
            logger.info("page-sync | error status saved | page=%s", page_id)
        except Exception as db_exc:
            logger.error("page-sync | failed to save error status | page=%s error=%s", page_id, db_exc)
        raise
    # The transaction-level advisory lock is released automatically by
    # db.commit() / db.rollback().


@router.delete("/page/{page_id}", response_model=DeletePageResponse)
async def delete_page(
    page_id: str,
    workspace_id: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    """Remove every RAG document for a Docmost page (called when the page is
    deleted or soft-deleted in Docmost, via UI or scaffolding).

    Deleting the rag_documents rows cascades to their chunks, jobs and access
    rows inside the workspace schema (ON DELETE CASCADE). Idempotent: if the
    page was never indexed or already removed, this returns deleted=0 so the
    repeated soft-delete / permanent-delete events from Docmost are harmless.
    """
    await set_workspace_schema(db, workspace_id)
    result = await db.execute(
        text("DELETE FROM rag_documents WHERE docmost_page_id = :pid AND workspace_id = :wid"),
        {"pid": page_id, "wid": workspace_id},
    )
    await db.commit()
    deleted = result.rowcount or 0
    logger.info(
        "page-delete | page=%s workspace=%s deleted=%d", page_id, workspace_id, deleted,
    )
    return DeletePageResponse(page_id=page_id, deleted=deleted)


@router.delete("/space/{space_id}", response_model=DeleteSpaceResponse)
async def delete_space(
    space_id: str,
    workspace_id: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    """Remove every RAG document belonging to a Docmost space (called when the
    space is deleted in Docmost, which cascade-deletes all its pages in the
    public schema).

    This is the explicit counterpart to the page-delete sync: because
    rag_documents live in the per-workspace schema — NOT the same database/schema
    as public.spaces / public.pages — no cross-schema FK CASCADE fires when the
    space row is deleted. Docmost must call this endpoint so the cleanup actually
    happens. Deleting the rag_documents rows then cascades to their chunks, jobs
    and access rows via the in-schema ON DELETE CASCADE. Idempotent: returns
    deleted=0 if the space had nothing indexed.
    """
    await set_workspace_schema(db, workspace_id)
    result = await db.execute(
        text("DELETE FROM rag_documents WHERE space_id = :sid AND workspace_id = :wid"),
        {"sid": space_id, "wid": workspace_id},
    )
    await db.commit()
    deleted = result.rowcount or 0
    logger.info(
        "space-delete | space=%s workspace=%s deleted=%d", space_id, workspace_id, deleted,
    )
    return DeleteSpaceResponse(space_id=space_id, deleted=deleted)


@router.get("/status/{job_id}", response_model=JobStatusResponse)
async def get_job_status(
    job_id: str,
    workspace_id: str | None = Query(None),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        text("""
            SELECT id, document_id, status, error, attempt_count, max_attempts, next_retry_at
            FROM public.rag_job_queue
            WHERE id = :jid
        """),
        {"jid": job_id},
    )
    row = result.mappings().fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Job not found")
    return JobStatusResponse(
        job_id=str(row["id"]),
        document_id=str(row["document_id"]),
        status=row["status"],
        error=row["error"],
        attempt_count=row.get("attempt_count"),
        next_retry_at=row["next_retry_at"].isoformat() if row.get("next_retry_at") else None,
    )
