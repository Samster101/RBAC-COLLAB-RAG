from pydantic import BaseModel, Field
from typing import Optional


# ── Ingest ────────────────────────────────────────────────────────────────

class IngestResponse(BaseModel):
    document_id: str
    job_id: str
    chunk_count: int
    parent_count: int
    page_count: int


class BatchIngestItem(BaseModel):
    filename: str
    status: str                     # queued | rejected
    document_id: Optional[str] = None
    job_id: Optional[str] = None
    error: Optional[str] = None


class BatchIngestResponse(BaseModel):
    batch_id: str
    accepted: int
    rejected: int
    items: list[BatchIngestItem]


class DeletePageResponse(BaseModel):
    page_id: str
    deleted: int          # number of rag_documents removed (0 if already gone)


class DeleteSpaceResponse(BaseModel):
    space_id: str
    deleted: int          # number of rag_documents removed across the space


# ── Status ────────────────────────────────────────────────────────────────

class JobStatusResponse(BaseModel):
    job_id: str
    document_id: str
    status: str          # queued | running | done | failed
    error: Optional[str] = None
    attempt_count: Optional[int] = None
    next_retry_at: Optional[str] = None


# ── Search ────────────────────────────────────────────────────────────────

class SearchRequest(BaseModel):
    query: str
    space_ids: list[str] = Field(default_factory=list)
    workspace_id: str
    top_k: int = 5
    include_parents: bool = True


class ChunkResult(BaseModel):
    chunk_id: str
    document_id: str
    content: str
    section_path: list[str]
    page_number: Optional[int]
    score: float
    parent_content: Optional[str] = None


class SearchResponse(BaseModel):
    results: list[ChunkResult]
    query: str


# ── Chat ─────────────────────────────────────────────────────────────────

class ChatMessage(BaseModel):
    role: str    # user | assistant
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage]
    space_ids: list[str] = Field(default_factory=list)
    workspace_id: str
    stream: bool = True
