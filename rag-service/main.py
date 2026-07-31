from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from api.deps import require_internal_token
from api.routes import health as health_router
from api.routes import ingest as ingest_router
from api.routes import search as search_router
from api.routes import chat as chat_router
from api.routes import workspace as workspace_router
from config import settings
from core.log import setup_logging, get_logger
from core.queue import worker as queue_worker
from db.connection import ensure_dispatch_table, ensure_embedding_dimension

setup_logging()
logger = get_logger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await ensure_dispatch_table()
    # Refuse to start if stored vectors no longer match the configured embedder —
    # never silently erase them. Operator must restore the embedder or reindex.
    await ensure_embedding_dimension()
    await queue_worker.start()
    logger.info("RAG service ready | version=%s workers=%d", settings.VERSION, settings.INGEST_WORKER_CONCURRENCY)
    yield
    await queue_worker.stop()
    logger.info("RAG service shutdown complete")


# Interactive API docs are disabled in production to avoid exposing the schema.
_docs_enabled = not settings.is_production

app = FastAPI(
    title=settings.SERVICE_NAME,
    version=settings.VERSION,
    docs_url="/docs" if _docs_enabled else None,
    redoc_url="/redoc" if _docs_enabled else None,
    openapi_url="/openapi.json" if _docs_enabled else None,
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Health/liveness/readiness probes stay open; every functional route requires
# the internal token.
_auth = [Depends(require_internal_token)]

app.include_router(health_router.router)
app.include_router(ingest_router.router, dependencies=_auth)
app.include_router(search_router.router, dependencies=_auth)
app.include_router(chat_router.router, dependencies=_auth)
app.include_router(workspace_router.router, dependencies=_auth)
