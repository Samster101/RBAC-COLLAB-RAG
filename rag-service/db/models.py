"""
SQLAlchemy ORM models matching the schema in db/init.sql.
Used for inserts and queries from the RAG service.
"""
from datetime import datetime, timezone
from sqlalchemy import (
    Column, String, Text, Integer, Boolean, DateTime,
    ForeignKey, ARRAY, CheckConstraint, Index,
)
from sqlalchemy.dialects.postgresql import UUID, JSONB
from sqlalchemy.orm import DeclarativeBase, relationship
from pgvector.sqlalchemy import Vector
import uuid
from config import settings


def _now():
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class RagDocument(Base):
    __tablename__ = "rag_documents"

    id              = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    workspace_id    = Column(UUID(as_uuid=True), nullable=False)
    space_id        = Column(UUID(as_uuid=True))
    docmost_page_id = Column(UUID(as_uuid=True))
    title           = Column(Text, nullable=False)
    source_type     = Column(String(32), nullable=False)
    storage_key     = Column(Text)
    storage_bucket  = Column(Text)
    status          = Column(String(32), nullable=False, default="pending")
    error_message   = Column(Text)
    created_by      = Column(UUID(as_uuid=True))
    created_at      = Column(DateTime(timezone=True), default=_now, nullable=False)
    updated_at      = Column(DateTime(timezone=True), default=_now, onupdate=_now, nullable=False)
    metadata_       = Column("metadata", JSONB, default=dict, nullable=False)

    chunks = relationship("RagChunk", back_populates="document", cascade="all, delete-orphan")
    jobs   = relationship("RagJob",   back_populates="document", cascade="all, delete-orphan")
    access = relationship("RagDocumentAccess", back_populates="document", cascade="all, delete-orphan")


class RagChunk(Base):
    __tablename__ = "rag_chunks"

    id              = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    document_id     = Column(UUID(as_uuid=True), ForeignKey("rag_documents.id", ondelete="CASCADE"), nullable=False)
    chunk_index     = Column(Integer, nullable=False)
    content         = Column(Text, nullable=False)
    embedding       = Column(Vector(settings.EMBEDDING_DIM))
    # fts_vector is managed via a DB trigger/update expression, not set from Python
    section_path    = Column(ARRAY(Text), nullable=False, default=list)
    page_number     = Column(Integer)
    start_char      = Column(Integer)
    end_char        = Column(Integer)
    token_count     = Column(Integer)
    is_parent       = Column(Boolean, nullable=False, default=False)
    parent_chunk_id = Column(UUID(as_uuid=True), ForeignKey("rag_chunks.id", ondelete="SET NULL"))
    metadata_       = Column("metadata", JSONB, default=dict, nullable=False)

    document = relationship("RagDocument", back_populates="chunks")


class RagJob(Base):
    __tablename__ = "rag_jobs"

    id            = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    document_id   = Column(UUID(as_uuid=True), ForeignKey("rag_documents.id", ondelete="CASCADE"), nullable=False)
    job_type      = Column(String(32), nullable=False)
    status        = Column(String(32), nullable=False, default="queued")
    started_at    = Column(DateTime(timezone=True))
    completed_at  = Column(DateTime(timezone=True))
    error         = Column(Text)
    created_at    = Column(DateTime(timezone=True), default=_now, nullable=False)
    attempt_count = Column(Integer, nullable=False, default=0)
    max_attempts  = Column(Integer, nullable=False, default=5)
    next_retry_at = Column(DateTime(timezone=True))
    heartbeat_at  = Column(DateTime(timezone=True))

    document = relationship("RagDocument", back_populates="jobs")


class RagJobQueue(Base):
    """Public-schema dispatch table polled by the worker. Never set search_path before using this."""
    __tablename__ = "rag_job_queue"

    id            = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    workspace_id  = Column(UUID(as_uuid=True), nullable=False)
    document_id   = Column(UUID(as_uuid=True), nullable=False)
    job_type      = Column(String(32), nullable=False)
    status        = Column(String(32), nullable=False, default="queued")
    attempt_count = Column(Integer, nullable=False, default=0)
    max_attempts  = Column(Integer, nullable=False, default=settings.INGEST_JOB_MAX_ATTEMPTS)
    next_retry_at = Column(DateTime(timezone=True))
    heartbeat_at  = Column(DateTime(timezone=True))
    started_at    = Column(DateTime(timezone=True))
    completed_at  = Column(DateTime(timezone=True))
    error         = Column(Text)
    created_at    = Column(DateTime(timezone=True), default=_now, nullable=False)


class RagDocumentAccess(Base):
    __tablename__ = "rag_document_access"

    document_id = Column(UUID(as_uuid=True), ForeignKey("rag_documents.id", ondelete="CASCADE"), primary_key=True)
    space_id    = Column(UUID(as_uuid=True), primary_key=True)

    document = relationship("RagDocument", back_populates="access")
