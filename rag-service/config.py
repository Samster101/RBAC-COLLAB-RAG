from typing import Literal

from pydantic import model_validator
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    SERVICE_NAME: str = "rag-service"
    VERSION: str = "0.1.0"
    APP_SECRET: str = ""

    # Deployment environment. In "production" the interactive API docs are
    # disabled and a configured RAG_INTERNAL_TOKEN is mandatory.
    ENV: Literal["development", "production"] = "development"

    # Shared secret for inbound service-to-service auth. Docmost sends it as the
    # X-Internal-RAG-Token header; every functional route validates it.
    RAG_INTERNAL_TOKEN: str = ""

    # Hard per-file upload cap enforced inside the RAG service so it never trusts
    # the caller's own limits (Docmost enforces the same 50 MiB on its side).
    MAX_PDF_BYTES: int = 50 * 1024 * 1024

    # Database (shared with Docmost Postgres + pgvector)
    # Accepts postgresql:// or postgresql+asyncpg:// — asyncpg driver is added automatically.
    DATABASE_URL: str = "postgresql://docmost:docmost@localhost:5434/docmost"

    # Object storage
    STORAGE_BACKEND: Literal["minio", "s3"] = "minio"
    STORAGE_ENDPOINT: str = "http://localhost:9000"
    STORAGE_BUCKET: str = "rag-documents"
    STORAGE_ACCESS_KEY: str = "minioadmin"
    STORAGE_SECRET_KEY: str = "minioadmin"
    AWS_REGION: str = "us-east-1"

    # Embeddings
    EMBEDDER_BACKEND: Literal["openai"] = "openai"
    EMBEDDER_MODEL: str = "text-embedding-3-small"
    EMBEDDING_DIM: int = 1536
    OPENAI_API_KEY: str = ""
    OPENAI_API_KEYS: str = ""

    # Reranker
    RERANKER_BACKEND: Literal["cohere"] = "cohere"
    COHERE_API_KEY: str = ""

    # LLM
    LLM_PROVIDER: Literal["openai"] = "openai"
    LLM_MODEL: str = "gpt-4o-mini"

    # Docmost integration (internal service-to-service calls)
    DOCMOST_BASE_URL: str = "http://localhost:3000"
    DOCMOST_SERVICE_TOKEN: str = ""
    DOCMOST_INTERNAL_TOKEN: str = ""

    # Search tuning
    TOP_K_RERANK: int = 5

    # Batch PDF ingest
    INGEST_BATCH_MAX_FILES: int = 25
    INGEST_WORKER_CONCURRENCY: int = 2
    INGEST_QUEUE_POLL_INTERVAL_SECONDS: float = 2.0
    INGEST_JOB_HEARTBEAT_SECONDS: float = 15.0
    INGEST_JOB_STALE_SECONDS: int = 900
    INGEST_JOB_MAX_ATTEMPTS: int = 5
    INGEST_RETRY_BASE_SECONDS: float = 5.0
    INGEST_RETRY_MAX_SECONDS: float = 300.0
    INGEST_SOURCE_CLEANUP_INTERVAL_SECONDS: float = 60.0
    INGEST_SOURCE_CLEANUP_GRACE_SECONDS: float = 300.0

    # Load from the single root .env (../../ relative to rag-service/ cwd)
    model_config = {"env_file": ["../.env", ".env"], "extra": "ignore"}

    @model_validator(mode="after")
    def normalize_settings(self) -> "Settings":
        """Normalize dependent settings after env vars are loaded."""
        url = self.DATABASE_URL
        if url.startswith("postgresql://"):
            self.DATABASE_URL = url.replace("postgresql://", "postgresql+asyncpg://", 1)
        elif url.startswith("postgres://"):
            self.DATABASE_URL = url.replace("postgres://", "postgresql+asyncpg://", 1)

        if self.EMBEDDER_BACKEND == "openai":
            if "text-embedding-3-large" in self.EMBEDDER_MODEL:
                self.EMBEDDING_DIM = 3072
            elif "text-embedding-3-small" in self.EMBEDDER_MODEL:
                self.EMBEDDING_DIM = 1536
            # Provider credentials may be supplied as encrypted workspace
            # overrides and are therefore validated at request time.

        if self.INGEST_BATCH_MAX_FILES < 1:
            raise ValueError("INGEST_BATCH_MAX_FILES must be >= 1")

        if self.INGEST_WORKER_CONCURRENCY < 1:
            raise ValueError("INGEST_WORKER_CONCURRENCY must be >= 1")

        if self.INGEST_QUEUE_POLL_INTERVAL_SECONDS <= 0:
            raise ValueError("INGEST_QUEUE_POLL_INTERVAL_SECONDS must be > 0")

        if self.INGEST_JOB_HEARTBEAT_SECONDS <= 0:
            raise ValueError("INGEST_JOB_HEARTBEAT_SECONDS must be > 0")

        if self.INGEST_JOB_STALE_SECONDS <= 0:
            raise ValueError("INGEST_JOB_STALE_SECONDS must be > 0")

        if self.INGEST_JOB_MAX_ATTEMPTS < 1:
            raise ValueError("INGEST_JOB_MAX_ATTEMPTS must be >= 1")

        if self.INGEST_RETRY_BASE_SECONDS <= 0:
            raise ValueError("INGEST_RETRY_BASE_SECONDS must be > 0")

        if self.INGEST_RETRY_MAX_SECONDS < self.INGEST_RETRY_BASE_SECONDS:
            raise ValueError("INGEST_RETRY_MAX_SECONDS must be >= INGEST_RETRY_BASE_SECONDS")

        if self.INGEST_SOURCE_CLEANUP_INTERVAL_SECONDS <= 0:
            raise ValueError("INGEST_SOURCE_CLEANUP_INTERVAL_SECONDS must be > 0")

        if self.INGEST_SOURCE_CLEANUP_GRACE_SECONDS < 0:
            raise ValueError("INGEST_SOURCE_CLEANUP_GRACE_SECONDS must be >= 0")

        if self.MAX_PDF_BYTES < 1:
            raise ValueError("MAX_PDF_BYTES must be >= 1")

        if self.is_production and not self.RAG_INTERNAL_TOKEN:
            raise ValueError("RAG_INTERNAL_TOKEN is required when ENV=production")

        return self

    @property
    def is_production(self) -> bool:
        return self.ENV == "production"

    def openai_api_keys(self) -> list[str]:
        keys = []
        if self.OPENAI_API_KEYS:
            keys.extend(
                key.strip()
                for key in self.OPENAI_API_KEYS.split(",")
                if key.strip()
            )
        if self.OPENAI_API_KEY:
            keys.append(self.OPENAI_API_KEY.strip())
        return list(dict.fromkeys(keys))


settings = Settings()
