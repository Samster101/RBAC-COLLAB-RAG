from dataclasses import dataclass
from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy.ext.asyncio import AsyncSession


@dataclass
class SemanticResult:
    chunk_id: str
    document_id: str
    page_id: str | None
    document_title: str
    content: str
    section_path: list[str]
    page_number: int | None
    score: float
    parent_chunk_id: str | None


async def semantic_search(
    db: AsyncSession,
    query_embedding: list[float],
    allowed_doc_ids: list[str],
    top_k: int = 20,
) -> list[SemanticResult]:
    """
    Dense vector similarity search using pgvector cosine distance.
    Scoped to allowed_doc_ids for access control.
    Returns only small chunks (is_parent=FALSE).
    """
    if not allowed_doc_ids or not query_embedding:
        return []

    # pgvector: <=> is cosine distance (lower = more similar), so score = 1 - distance
    stmt = text("""
        SELECT
            c.id::text            AS chunk_id,
            c.document_id::text   AS document_id,
            d.docmost_page_id::text AS page_id,
            d.title               AS document_title,
            c.content,
            c.section_path,
            c.page_number,
            c.parent_chunk_id::text AS parent_chunk_id,
            1 - (c.embedding <=> CAST(:query_vec AS vector)) AS score
        FROM rag_chunks c
        JOIN rag_documents d ON d.id = c.document_id
        WHERE
            c.embedding IS NOT NULL
            AND c.document_id = ANY(:doc_ids)
            AND c.is_parent = FALSE
        ORDER BY c.embedding <=> CAST(:query_vec AS vector)
        LIMIT :top_k
    """).bindparams(bindparam("doc_ids", type_=ARRAY(UUID)))

    rows = await db.execute(stmt, {
        "query_vec": str(query_embedding),
        "doc_ids": allowed_doc_ids,
        "top_k": top_k,
    })

    results = []
    for row in rows.mappings().all():
        results.append(SemanticResult(
            chunk_id=row["chunk_id"],
            document_id=row["document_id"],
            page_id=row["page_id"],
            document_title=row["document_title"],
            content=row["content"],
            section_path=list(row["section_path"] or []),
            page_number=row["page_number"],
            score=float(row["score"]),
            parent_chunk_id=row["parent_chunk_id"],
        ))
    return results
