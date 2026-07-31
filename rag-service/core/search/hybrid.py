"""
Hybrid search: BM25 + semantic search fused with Reciprocal Rank Fusion (RRF).

RRF formula per document d across result lists L:
    RRF(d) = sum over L of  1 / (k + rank(d, L))
where k=60 is an empirical constant that dampens the impact of high ranks.

After fusion, the top candidates are reranked by a cross-encoder for final ordering.
"""
from dataclasses import dataclass
from sqlalchemy.ext.asyncio import AsyncSession

from core.search.bm25 import bm25_search
from core.search.semantic import semantic_search
from adapters.embedder.base import BaseEmbedder
from adapters.reranker.base import BaseReranker

RRF_K = 60


@dataclass
class HybridResult:
    chunk_id: str
    document_id: str
    page_id: str | None
    document_title: str
    content: str
    section_path: list[str]
    page_number: int | None
    rrf_score: float
    final_score: float
    parent_chunk_id: str | None


async def resolve_allowed_doc_ids(
    db: AsyncSession,
    space_ids: list[str],
) -> list[str]:
    """Return document IDs accessible to the user via their space memberships.

    Only documents that are fully indexed (status = 'ready') are returned, so
    failed/pending rows — or stale rows whose Docmost page was just deleted —
    never leak into chat retrieval before the delete-sync removes them.
    """
    if not space_ids:
        return []
    from sqlalchemy import bindparam, text
    from sqlalchemy.dialects.postgresql import ARRAY, UUID
    stmt = text("""
        SELECT DISTINCT a.document_id::text
        FROM rag_document_access a
        JOIN rag_documents d ON d.id = a.document_id
        WHERE a.space_id = ANY(:space_ids)
          AND d.status = 'ready'
    """).bindparams(bindparam("space_ids", type_=ARRAY(UUID)))
    rows = await db.execute(stmt, {"space_ids": space_ids})
    return [r[0] for r in rows.fetchall()]


async def hybrid_search(
    db: AsyncSession,
    embedder: BaseEmbedder,
    reranker: BaseReranker,
    *,
    query: str,
    space_ids: list[str],
    top_k: int = 5,
    retrieval_k: int = 20,
) -> list[HybridResult]:
    """
    Full hybrid search pipeline:
    1. Resolve allowed document IDs from user's space access
    2. BM25 search + semantic search in parallel
    3. RRF fusion
    4. Rerank top candidates
    5. Return top_k results
    """
    allowed_doc_ids = await resolve_allowed_doc_ids(db, space_ids)
    if not allowed_doc_ids:
        return []

    # Embed query + BM25 in parallel
    query_embeddings, bm25_results = await __import__("asyncio").gather(
        embedder.embed([query]),
        bm25_search(db, query, allowed_doc_ids, top_k=retrieval_k),
    )
    query_vec = query_embeddings[0]

    semantic_results = await semantic_search(db, query_vec, allowed_doc_ids, top_k=retrieval_k)

    # Build RRF score map: chunk_id -> score
    scores: dict[str, float] = {}
    chunk_data: dict[str, dict] = {}

    for rank, r in enumerate(bm25_results, start=1):
        scores[r.chunk_id] = scores.get(r.chunk_id, 0.0) + 1.0 / (RRF_K + rank)
        chunk_data[r.chunk_id] = {
            "document_id": r.document_id,
            "page_id": r.page_id,
            "document_title": r.document_title,
            "content": r.content,
            "section_path": r.section_path,
            "page_number": r.page_number,
            "parent_chunk_id": r.parent_chunk_id,
        }

    for rank, r in enumerate(semantic_results, start=1):
        scores[r.chunk_id] = scores.get(r.chunk_id, 0.0) + 1.0 / (RRF_K + rank)
        chunk_data.setdefault(r.chunk_id, {
            "document_id": r.document_id,
            "page_id": r.page_id,
            "document_title": r.document_title,
            "content": r.content,
            "section_path": r.section_path,
            "page_number": r.page_number,
            "parent_chunk_id": r.parent_chunk_id,
        })

    # Sort by RRF score, take top candidates for reranking
    ranked = sorted(scores.items(), key=lambda x: x[1], reverse=True)
    candidates = ranked[: max(top_k * 3, 15)]  # give reranker enough candidates

    if not candidates:
        return []

    # Build reranker input
    candidate_ids = [cid for cid, _ in candidates]
    candidate_texts = [chunk_data[cid]["content"] for cid in candidate_ids]

    reranked = await reranker.rerank(query, candidate_texts)
    # reranked is a list of (index, score) sorted by score desc

    results: list[HybridResult] = []
    for idx, final_score in reranked[:top_k]:
        cid = candidate_ids[idx]
        data = chunk_data[cid]
        results.append(HybridResult(
            chunk_id=cid,
            document_id=data["document_id"],
            page_id=data["page_id"],
            document_title=data["document_title"],
            content=data["content"],
            section_path=data["section_path"],
            page_number=data["page_number"],
            rrf_score=scores[cid],
            final_score=final_score,
            parent_chunk_id=data["parent_chunk_id"],
        ))

    return results
