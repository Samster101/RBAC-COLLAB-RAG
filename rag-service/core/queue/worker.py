"""
DB-backed ingest queue worker.

- Jobs are durably stored in public.rag_job_queue (dispatch) and ws_*.rag_jobs (audit).
- The worker polls public.rag_job_queue with bare sessions; it learns workspace_id
  from that table, so the in-memory queue carries both workspace_id and job_id.
- It opens a workspace-schema session only when reading/writing per-workspace data
  (rag_documents, rag_chunks, rag_jobs) after SET search_path.
- Failed jobs are retried with exponential backoff up to max_attempts.
- Stale 'running' jobs (heartbeat expired) are automatically re-enqueued.
"""
import asyncio
import random
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from config import settings
from core.log import get_logger
from db.connection import SessionLocal, set_workspace_schema

logger = get_logger(__name__)

QueueItem = tuple[str, str]

_job_queue: asyncio.Queue[QueueItem] = asyncio.Queue()
_worker_tasks: list[asyncio.Task] = []
_stale_task: asyncio.Task | None = None
_source_cleanup_task: asyncio.Task | None = None
_shutdown: asyncio.Event | None = None


def get_queue() -> asyncio.Queue[QueueItem]:
    return _job_queue


async def enqueue(job_id: str, workspace_id: str) -> None:
    await _job_queue.put((workspace_id, job_id))


async def start() -> None:
    global _shutdown, _stale_task, _source_cleanup_task
    _shutdown = asyncio.Event()

    recovered = await _recover_on_startup()
    logger.info("queue_worker | startup recovery complete | enqueued=%d", recovered)

    n = settings.INGEST_WORKER_CONCURRENCY
    for i in range(n):
        task = asyncio.create_task(_worker_loop(i), name=f"ingest-worker-{i}")
        _worker_tasks.append(task)

    _stale_task = asyncio.create_task(_stale_recovery_loop(), name="ingest-stale-recovery")
    _source_cleanup_task = asyncio.create_task(
        _source_cleanup_loop(), name="ingest-source-cleanup"
    )
    logger.info("queue_worker | started | workers=%d", n)


async def stop() -> None:
    if _shutdown:
        _shutdown.set()
    tasks = list(_worker_tasks)
    if _stale_task:
        tasks.append(_stale_task)
    if _source_cleanup_task:
        tasks.append(_source_cleanup_task)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    _worker_tasks.clear()
    logger.info("queue_worker | stopped")


async def _recover_on_startup() -> int:
    """Reset stale running jobs and load all queued jobs into the in-memory queue."""
    queued: list[QueueItem] = []
    stale_cutoff = datetime.now(timezone.utc) - timedelta(seconds=settings.INGEST_JOB_STALE_SECONDS)

    async with SessionLocal() as db:
        await db.execute(text("""
            UPDATE public.rag_job_queue
            SET status = 'queued', started_at = NULL, heartbeat_at = NULL
            WHERE status = 'running'
              AND (heartbeat_at IS NULL OR heartbeat_at < :cutoff)
              AND attempt_count < max_attempts
        """), {"cutoff": stale_cutoff})
        await db.commit()

        rows = await db.execute(text("""
            SELECT id, workspace_id FROM public.rag_job_queue
            WHERE status = 'queued'
              AND (next_retry_at IS NULL OR next_retry_at <= now())
            ORDER BY created_at
        """))
        queued = [(str(row[1]), str(row[0])) for row in rows.fetchall()]

    for item in queued:
        await _job_queue.put(item)

    return len(queued)


async def _stale_recovery_loop() -> None:
    """Periodically re-enqueue jobs whose worker died without a final status update."""
    poll_interval = max(60.0, settings.INGEST_JOB_STALE_SECONDS / 4)
    while True:
        try:
            await asyncio.sleep(poll_interval)
            stale_jobs: list[QueueItem] = []
            stale_cutoff = datetime.now(timezone.utc) - timedelta(seconds=settings.INGEST_JOB_STALE_SECONDS)

            async with SessionLocal() as db:
                result = await db.execute(text("""
                    UPDATE public.rag_job_queue
                    SET status = 'queued', heartbeat_at = NULL
                    WHERE status = 'running'
                      AND heartbeat_at < :cutoff
                      AND attempt_count < max_attempts
                    RETURNING id, workspace_id
                """), {"cutoff": stale_cutoff})
                stale_jobs = [(str(row[1]), str(row[0])) for row in result.fetchall()]
                await db.commit()

            for workspace_id, job_id in stale_jobs:
                await _job_queue.put((workspace_id, job_id))
                logger.warning(
                    "queue_worker | re-enqueued stale job | workspace=%s job=%s",
                    workspace_id,
                    job_id,
                )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("queue_worker | stale_recovery error: %s", exc, exc_info=True)


async def _source_cleanup_loop() -> None:
    """Retry durable source cleanup intents until they succeed."""
    while True:
        try:
            await _cleanup_sources_once()
            await asyncio.sleep(settings.INGEST_SOURCE_CLEANUP_INTERVAL_SECONDS)
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("queue_worker | source_cleanup error: %s", exc, exc_info=True)
            await asyncio.sleep(settings.INGEST_SOURCE_CLEANUP_INTERVAL_SECONDS)


async def _cleanup_sources_once(storage=None) -> int:
    async with SessionLocal() as db:
        result = await db.execute(text("""
            SELECT storage_key, workspace_id, document_id, attempt_count
            FROM public.rag_source_cleanup_queue
            WHERE available_at <= now()
            ORDER BY available_at
            LIMIT 50
        """))
        rows = result.mappings().all()

    if not rows:
        return 0

    from core.pipeline.ingest import delete_ingest_source

    if storage is None:
        from api.routes.ingest import get_storage
        storage = get_storage()
    cleaned = 0
    for row in rows:
        storage_key = row["storage_key"]
        workspace_id = str(row["workspace_id"])
        doc_id = str(row["document_id"])
        try:
            async with SessionLocal() as db:
                await set_workspace_schema(db, workspace_id)
                await delete_ingest_source(
                    db,
                    storage,
                    workspace_id=workspace_id,
                    doc_id=doc_id,
                    storage_key=storage_key,
                )
            cleaned += 1
        except Exception as exc:
            attempt = int(row["attempt_count"]) + 1
            delay = min(60 * (2 ** min(attempt - 1, 6)), 3600)
            async with SessionLocal() as db:
                await db.execute(text("""
                    UPDATE public.rag_source_cleanup_queue
                    SET attempt_count = :attempt,
                        available_at = now() + make_interval(secs => :delay),
                        last_error = :error,
                        updated_at = now()
                    WHERE storage_key = :storage_key
                """), {
                    "attempt": attempt,
                    "delay": delay,
                    "error": str(exc),
                    "storage_key": storage_key,
                })
                await db.commit()
            logger.warning(
                "queue_worker | source cleanup deferred | workspace=%s doc=%s key=%s attempt=%d error=%s",
                workspace_id, doc_id, storage_key, attempt, exc,
            )
    return cleaned


async def _worker_loop(worker_id: int) -> None:
    logger.info("queue_worker | worker %d ready", worker_id)
    while True:
        try:
            workspace_id, job_id = await _job_queue.get()
        except asyncio.CancelledError:
            break

        try:
            await _process_job(worker_id, workspace_id, job_id)
        except asyncio.CancelledError:
            _job_queue.task_done()
            break
        except Exception as exc:
            logger.error(
                "queue_worker | worker=%d unhandled error workspace=%s job=%s: %s",
                worker_id,
                workspace_id,
                job_id,
                exc,
                exc_info=True,
            )
        finally:
            _job_queue.task_done()


async def _process_job(worker_id: int, workspace_id: str, job_id: str) -> None:
    t_start = time.monotonic()

    # Step 1: Claim from the public dispatch table; it carries workspace_id.
    async with SessionLocal() as db:
        await set_workspace_schema(db, workspace_id)
        result = await db.execute(text("""
            UPDATE public.rag_job_queue
            SET status = 'running', started_at = now(), heartbeat_at = now()
            WHERE id = :jid
              AND status = 'queued'
              AND (next_retry_at IS NULL OR next_retry_at <= now())
            RETURNING workspace_id, document_id, attempt_count, max_attempts
        """), {"jid": job_id})
        row = result.mappings().fetchone()
        if not row:
            logger.debug(
                "queue_worker | workspace=%s job=%s already claimed or not ready, skipping",
                workspace_id,
                job_id,
            )
            return
        workspace_id = str(row["workspace_id"])
        doc_id = str(row["document_id"])
        attempt = row["attempt_count"]
        max_attempts = row["max_attempts"]
        await db.commit()

    logger.info(
        "queue_worker | worker=%d workspace=%s job=%s doc=%s attempt=%d/%d",
        worker_id,
        workspace_id,
        job_id,
        doc_id,
        attempt + 1,
        max_attempts,
    )

    # Step 2: Fetch document metadata from the workspace schema.
    async with SessionLocal() as db:
        await set_workspace_schema(db, workspace_id)
        doc_row = await db.execute(text("""
            SELECT storage_key, space_id, title, created_by, metadata
            FROM rag_documents WHERE id = :did
        """), {"did": doc_id})
        doc = doc_row.mappings().fetchone()

    if not doc or not doc["storage_key"]:
        logger.error("queue_worker | workspace=%s job=%s doc=%s missing storage_key", workspace_id, job_id, doc_id)
        await _mark_failed(workspace_id, job_id, doc_id, "Missing storage_key on document")
        return

    storage_key = doc["storage_key"]
    doc_meta = doc["metadata"] or {}
    heartbeat_task = asyncio.create_task(_heartbeat_loop(workspace_id, job_id))

    try:
        from api.routes.ingest import get_storage
        from core.workspace_config import get_workspace_embedder
        storage = get_storage()

        logger.info("queue_worker | workspace=%s job=%s downloading | key=%s", workspace_id, job_id, storage_key)
        pdf_data = await storage.download(storage_key)
        filename = doc_meta.get("original_filename", storage_key.split("/")[-1])

        from core.pipeline.ingest import _persist_ingest, delete_ingest_source
        # Step 3: Run ingest pipeline in a workspace-schema session.
        async with SessionLocal() as db:
            await set_workspace_schema(db, workspace_id)
            embedder = await get_workspace_embedder(db, workspace_id)
            stats = await _persist_ingest(db, embedder, pdf_data=pdf_data, doc_id=doc_id, job_id=job_id)
            await db.commit()
        if doc_meta.get("build_page") and doc.get("space_id"):
            from api.routes.ingest import _run_doc_agent
            await _run_doc_agent(
                pdf_data=pdf_data,
                filename=filename,
                title=doc["title"],
                workspace_id=workspace_id,
                created_by=str(doc["created_by"]) if doc["created_by"] else None,
                space_id=str(doc["space_id"]),
                parent_page_id=doc_meta.get("parent_page_id"),
                document_id=doc_id,
                fs_node_id=doc_meta.get("fs_node_id"),
            )

        # Only mark the job done and remove the source after every requested
        # ingestion stage, including Docmost page creation, has succeeded.
        async with SessionLocal() as db:
            await set_workspace_schema(db, workspace_id)
            await delete_ingest_source(
                db, storage, workspace_id=workspace_id, doc_id=doc_id,
                storage_key=storage_key,
            )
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

        if doc_meta.get("fs_node_id"):
            try:
                await _notify_docmost_fs_node_complete(
                    workspace_id=workspace_id,
                    node_id=doc_meta.get("fs_node_id"),
                    document_id=doc_id,
                )
            except Exception as callback_exc:
                logger.warning(
                    "queue_worker | fs complete callback failed | workspace=%s job=%s node=%s error=%s",
                    workspace_id,
                    job_id,
                    doc_meta.get("fs_node_id"),
                    callback_exc,
                )

        elapsed = time.monotonic() - t_start
        logger.info(
            "queue_worker | workspace=%s job=%s done | doc=%s chunks=%d pages=%d elapsed=%.2fs",
            workspace_id, job_id, doc_id, stats["chunk_count"], stats["page_count"], elapsed,
        )

    except Exception as exc:
        elapsed = time.monotonic() - t_start
        from adapters.embedder.errors import EmbeddingProviderError

        if isinstance(exc, EmbeddingProviderError):
            logger.error(
                "queue_worker | workspace=%s job=%s provider failed | attempt=%d/%d elapsed=%.2fs error=%s retryable=%s",
                workspace_id, job_id, attempt + 1, max_attempts, elapsed, exc, exc.retryable,
            )
        else:
            logger.error(
                "queue_worker | workspace=%s job=%s failed | attempt=%d/%d elapsed=%.2fs error=%s",
                workspace_id, job_id, attempt + 1, max_attempts, elapsed, exc, exc_info=True,
            )
        next_attempt = attempt + 1
        if isinstance(exc, EmbeddingProviderError) and not exc.retryable:
            await _mark_failed(workspace_id, job_id, doc_id, str(exc))
        elif next_attempt >= max_attempts:
            await _mark_failed(workspace_id, job_id, doc_id, str(exc))
        else:
            delay = _backoff(next_attempt)
            await _schedule_retry(workspace_id, job_id, doc_id, next_attempt, max_attempts, delay, str(exc))
    finally:
        heartbeat_task.cancel()
        await asyncio.gather(heartbeat_task, return_exceptions=True)


async def _heartbeat_loop(workspace_id: str, job_id: str) -> None:
    interval = settings.INGEST_JOB_HEARTBEAT_SECONDS
    while True:
        await asyncio.sleep(interval)
        try:
            async with SessionLocal() as db:
                await set_workspace_schema(db, workspace_id)
                await db.execute(text(
                    "UPDATE public.rag_job_queue SET heartbeat_at = now() WHERE id = :jid"
                ), {"jid": job_id})
                await db.commit()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("queue_worker | heartbeat failed | workspace=%s job=%s error=%s", workspace_id, job_id, exc)


async def _mark_failed(workspace_id: str, job_id: str, doc_id: str, error: str) -> None:
    storage_key = None
    fs_node_id = None
    async with SessionLocal() as db:
        await set_workspace_schema(db, workspace_id)
        row = await db.execute(text(
            "SELECT storage_key, metadata FROM rag_documents WHERE id=:did"
        ), {"did": doc_id})
        doc_row = row.mappings().fetchone()
        if doc_row:
            storage_key = doc_row["storage_key"]
            metadata = doc_row["metadata"] or {}
            fs_node_id = metadata.get("fs_node_id")
        await db.execute(text("""
            UPDATE public.rag_job_queue
            SET status='failed', error=:err, completed_at=now()
            WHERE id=:jid
        """), {"jid": job_id, "err": error})
        await db.commit()
        await db.execute(text("""
            UPDATE rag_jobs
            SET status='failed', error=:err, completed_at=now()
            WHERE id=:jid
        """), {"jid": job_id, "err": error})
        await db.execute(text("""
            UPDATE rag_documents
            SET status='error', error_message=:err, updated_at=now()
            WHERE id=:did
        """), {"did": doc_id, "err": error})
        await db.execute(text(
            "DELETE FROM rag_chunks WHERE document_id=:did"
        ), {"did": doc_id})
        await db.commit()
        if storage_key:
            try:
                from api.routes.ingest import get_storage
                from core.pipeline.ingest import delete_ingest_source
                await delete_ingest_source(
                    db, get_storage(), workspace_id=workspace_id, doc_id=doc_id,
                    storage_key=storage_key,
                )
            except Exception as cleanup_exc:
                logger.error(
                    "queue_worker | terminal source cleanup failed | workspace=%s job=%s key=%s error=%s",
                    workspace_id, job_id, storage_key, cleanup_exc,
                )
    logger.error("queue_worker | workspace=%s job=%s permanently failed: %s", workspace_id, job_id, error)
    if fs_node_id:
        try:
            await _notify_docmost_fs_node_failed(
                workspace_id=workspace_id,
                node_id=fs_node_id,
                error=error,
            )
        except Exception as callback_exc:
            logger.warning(
                "queue_worker | fs fail callback failed | workspace=%s job=%s node=%s error=%s",
                workspace_id,
                job_id,
                fs_node_id,
                callback_exc,
            )


async def _schedule_retry(
    workspace_id: str,
    job_id: str,
    doc_id: str,
    next_attempt: int,
    max_attempts: int,
    delay: float,
    error: str,
) -> None:
    retry_at = datetime.now(timezone.utc) + timedelta(seconds=delay)

    async with SessionLocal() as db:
        await set_workspace_schema(db, workspace_id)
        await db.execute(text("""
            UPDATE public.rag_job_queue
            SET status='queued',
                attempt_count=:attempt,
                max_attempts=:max_att,
                next_retry_at=:retry_at,
                error=:err
            WHERE id=:jid
        """), {"jid": job_id, "attempt": next_attempt, "max_att": max_attempts,
               "retry_at": retry_at, "err": error})
        await db.commit()

    async with SessionLocal() as db:
        await set_workspace_schema(db, workspace_id)
        await db.execute(text("""
            UPDATE rag_jobs
            SET status='queued',
                attempt_count=:attempt,
                max_attempts=:max_att,
                next_retry_at=:retry_at,
                error=:err
            WHERE id=:jid
        """), {
            "jid": job_id,
            "attempt": next_attempt,
            "max_att": max_attempts,
            "retry_at": retry_at,
            "err": error,
        })
        await db.execute(text(
            "UPDATE rag_documents SET status='pending', updated_at=now() WHERE id=:did"
        ), {"did": doc_id})
        await db.commit()

    asyncio.create_task(_delayed_enqueue(workspace_id, job_id, delay))
    logger.warning(
        "queue_worker | workspace=%s job=%s retry %d/%d in %.0fs | retry_at=%s",
        workspace_id,
        job_id,
        next_attempt,
        max_attempts,
        delay,
        retry_at.isoformat(),
    )


async def _delayed_enqueue(workspace_id: str, job_id: str, delay: float) -> None:
    await asyncio.sleep(delay)
    await _job_queue.put((workspace_id, job_id))


def _backoff(attempt: int) -> float:
    base = settings.INGEST_RETRY_BASE_SECONDS
    cap = settings.INGEST_RETRY_MAX_SECONDS
    delay = min(base * (2 ** (attempt - 1)), cap)
    jitter = random.uniform(0, delay * 0.25)
    return delay + jitter


async def _notify_docmost_fs_node_complete(
    *,
    workspace_id: str,
    node_id: str,
    document_id: str,
) -> None:
    if not settings.DOCMOST_INTERNAL_TOKEN:
        logger.warning("queue_worker | fs complete callback skipped: DOCMOST_INTERNAL_TOKEN missing")
        return
    import httpx
    async with httpx.AsyncClient(timeout=10.0) as http:
        resp = await http.post(
            f"{settings.DOCMOST_BASE_URL.rstrip('/')}/api/internal/fs/nodes/complete",
            json={
                "nodeId": node_id,
                "workspaceId": workspace_id,
                "documentId": document_id,
            },
            headers={"x-internal-rag-token": settings.DOCMOST_INTERNAL_TOKEN},
        )
        resp.raise_for_status()
        logger.info("queue_worker | fs complete callback ok | node=%s doc=%s", node_id, document_id)


async def _notify_docmost_fs_node_failed(
    *,
    workspace_id: str,
    node_id: str,
    error: str,
) -> None:
    if not settings.DOCMOST_INTERNAL_TOKEN:
        logger.warning("queue_worker | fs fail callback skipped: DOCMOST_INTERNAL_TOKEN missing")
        return
    import httpx
    async with httpx.AsyncClient(timeout=10.0) as http:
        resp = await http.post(
            f"{settings.DOCMOST_BASE_URL.rstrip('/')}/api/internal/fs/nodes/fail",
            json={
                "nodeId": node_id,
                "workspaceId": workspace_id,
                "errorMessage": error,
            },
            headers={"x-internal-rag-token": settings.DOCMOST_INTERNAL_TOKEN},
        )
        resp.raise_for_status()
        logger.info("queue_worker | fs fail callback ok | node=%s", node_id)
