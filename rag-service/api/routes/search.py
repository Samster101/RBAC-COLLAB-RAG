from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import text

from db.connection import get_db, set_workspace_schema
from api.schemas import SearchRequest, SearchResponse, ChunkResult
from core.search.hybrid import hybrid_search, resolve_allowed_doc_ids
from config import settings
from core.workspace_config import resolve_workspace_config

router = APIRouter(prefix="/search", tags=["search"])

async def _fetch_parent_content(
    db: AsyncSession,
    parent_chunk_id: str | None,
    allowed_doc_ids: list[str],
) -> str | None:
    if not parent_chunk_id:
        return None
    row = await db.execute(
        text(
            "SELECT content FROM rag_chunks"
            " WHERE id = :id AND document_id = ANY(:doc_ids)"
        ),
        {"id": parent_chunk_id, "doc_ids": allowed_doc_ids},
    )
    row = row.fetchone()
    return row[0] if row else None


@router.post("", response_model=SearchResponse)
async def search(req: SearchRequest, db: AsyncSession = Depends(get_db)):
    """
    Hybrid search: BM25 + semantic search fused with RRF, then reranked.
    space_ids controls which documents the user can access (injected by NestJS from session).
    """
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="query must not be empty")

    await set_workspace_schema(db, req.workspace_id)
    runtime = await resolve_workspace_config(db, req.workspace_id)
    openai_keys = runtime.openai_api_keys()
    if not openai_keys:
        raise HTTPException(status_code=503, detail="OpenAI API key is not configured")
    from adapters.embedder.openai_adapter import OpenAIEmbedder
    from adapters.reranker.cohere_adapter import CohereReranker
    embedder = OpenAIEmbedder(openai_keys, runtime.get("EMBEDDER_MODEL"))
    reranker = CohereReranker(runtime.get("COHERE_API_KEY"))

    allowed_doc_ids = await resolve_allowed_doc_ids(db, req.space_ids)

    try:
        results = await hybrid_search(
            db,
            embedder,
            reranker,
            query=req.query,
            space_ids=req.space_ids,
            top_k=req.top_k,
        )
    except Exception as exc:
        from adapters.embedder.errors import EmbeddingProviderError

        if isinstance(exc, EmbeddingProviderError):
            raise HTTPException(
                status_code=exc.status_code,
                detail={"message": str(exc), "retryable": exc.retryable},
            ) from exc
        raise

    chunks: list[ChunkResult] = []
    for r in results:
        parent_content = None
        if req.include_parents and r.parent_chunk_id:
            parent_content = await _fetch_parent_content(db, r.parent_chunk_id, allowed_doc_ids)

        chunks.append(ChunkResult(
            chunk_id=r.chunk_id,
            document_id=r.document_id,
            content=r.content,
            section_path=r.section_path,
            page_number=r.page_number,
            score=r.final_score,
            parent_content=parent_content,
        ))

    return SearchResponse(results=chunks, query=req.query)
