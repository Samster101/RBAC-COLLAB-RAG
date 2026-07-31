from fastapi import APIRouter, Response, status

from db.connection import check_db_connection
from config import settings

router = APIRouter()


@router.get("/health")
async def health():
    db_ok = await check_db_connection()
    return {
        "status": "ok" if db_ok else "degraded",
        "version": settings.VERSION,
        "db": "connected" if db_ok else "unreachable",
        "embedder": settings.EMBEDDER_BACKEND,
        "storage": settings.STORAGE_BACKEND,
    }


@router.get("/health/live")
async def health_live():
    """Liveness probe: the process is up and serving. No dependencies checked."""
    return {"status": "ok"}


@router.get("/health/ready")
async def health_ready(response: Response):
    """Readiness probe: returns 503 unless Postgres and object storage are reachable."""
    from api.routes.ingest import get_storage

    db_ok = await check_db_connection()
    try:
        storage_ok = await get_storage().health_check()
    except Exception:
        storage_ok = False

    ready = db_ok and storage_ok
    if not ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "status": "ready" if ready else "not_ready",
        "db": "connected" if db_ok else "unreachable",
        "storage": "connected" if storage_ok else "unreachable",
    }


@router.get("/")
async def root():
    return {"service": settings.SERVICE_NAME, "version": settings.VERSION}
