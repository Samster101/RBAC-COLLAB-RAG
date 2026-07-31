import time
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
import json

from db.connection import get_db, set_workspace_schema
from api.schemas import ChatRequest
from core.search.hybrid import hybrid_search
from core.log import get_logger
from config import settings
from core.workspace_config import resolve_workspace_config

logger = get_logger(__name__)

router = APIRouter(prefix="/chat", tags=["chat"])

RAG_SYSTEM_PROMPT = """You are a helpful assistant with access to a knowledge base.
Use the retrieved context below to answer the user's question accurately and concisely.
If the context does not contain enough information, say so clearly.
Do not make up facts not present in the context.
When you use information from a source, cite it inline using its source marker, such as [S1].
Only cite sources that directly support the sentence. Do not cite sources you did not use.

Retrieved context:
{context}"""

@router.post("")
async def chat(req: ChatRequest, db: AsyncSession = Depends(get_db)):
    """
    RAG chat: retrieve relevant chunks, inject as context, stream LLM response.
    Returns SSE stream compatible with Docmost's existing ai-chat frontend.
    """
    t_start = time.monotonic()

    # Extract the last user message as the search query
    user_messages = [m for m in req.messages if m.role == "user"]
    query = user_messages[-1].content if user_messages else ""

    logger.info(
        "chat | start | workspace=%s spaces=%d history=%d query_len=%d",
        req.workspace_id, len(req.space_ids), len(req.messages), len(query),
    )

    await set_workspace_schema(db, req.workspace_id)
    runtime = await resolve_workspace_config(db, req.workspace_id)
    openai_keys = runtime.openai_api_keys()
    if not openai_keys:
        raise HTTPException(status_code=503, detail="OpenAI API key is not configured")
    from adapters.embedder.openai_adapter import OpenAIEmbedder
    from adapters.reranker.cohere_adapter import CohereReranker
    from adapters.llm.openai_adapter import OpenAIAdapter
    embedder = OpenAIEmbedder(openai_keys, runtime.get("EMBEDDER_MODEL"))
    reranker = CohereReranker(runtime.get("COHERE_API_KEY"))
    llm = OpenAIAdapter(openai_keys[0], runtime.get("LLM_MODEL"))

    # Retrieve relevant context
    t_search = time.monotonic()
    try:
        search_results = await hybrid_search(
            db,
            embedder,
            reranker,
            query=query,
            space_ids=req.space_ids,
            top_k=runtime.get_int("TOP_K_RERANK"),
        )
    except Exception as exc:
        from adapters.embedder.errors import EmbeddingProviderError

        if isinstance(exc, EmbeddingProviderError):
            raise HTTPException(
                status_code=exc.status_code,
                detail={"message": str(exc), "retryable": exc.retryable},
            ) from exc
        raise
    logger.info(
        "chat | search done | results=%d elapsed=%.2fs",
        len(search_results), time.monotonic() - t_search,
    )

    if not search_results:
        logger.warning(
            "chat | no search results | workspace=%s spaces=%s — check rag_document_access and that pages are synced",
            req.workspace_id, req.space_ids,
        )

    # Build context block
    context_parts = []
    sources = []
    for idx, r in enumerate(search_results, start=1):
        source_id = f"S{idx}"
        section = " > ".join(r.section_path) if r.section_path else r.document_title
        sources.append({
            "sourceId": source_id,
            "chunkId": r.chunk_id,
            "documentId": r.document_id,
            "pageId": r.page_id,
            "title": r.document_title,
            "sectionPath": r.section_path,
            "pageNumber": r.page_number,
            "score": r.final_score,
        })
        context_parts.append(
            "\n".join([
                f"[{source_id}]",
                f"title: {r.document_title}",
                f"page_id: {r.page_id or ''}",
                f"chunk_id: {r.chunk_id}",
                f"section: {section}",
                "content:",
                r.content,
            ])
        )
        logger.debug("chat | context chunk | section=%s score=%.4f", r.section_path, r.final_score)

    context = "\n\n---\n\n".join(context_parts) if context_parts else "No relevant context found."
    system = RAG_SYSTEM_PROMPT.format(context=context)

    messages_dicts = [{"role": m.role, "content": m.content} for m in req.messages]

    async def event_stream():
        t_llm = time.monotonic()
        char_count = 0
        try:
            logger.debug("chat | streaming LLM response | provider=%s model=%s", settings.LLM_PROVIDER, settings.LLM_MODEL)
            yield f"data: {json.dumps({'type': 'sources', 'sources': sources})}\n\n"
            async for delta in llm.stream_chat(messages_dicts, system=system):
                char_count += len(delta)
                yield f"data: {json.dumps({'type': 'content', 'text': delta})}\n\n"
            logger.info(
                "chat | done | chars=%d llm_elapsed=%.2fs total=%.2fs",
                char_count, time.monotonic() - t_llm, time.monotonic() - t_start,
            )
            yield f"data: {json.dumps({'type': 'done'})}\n\n"
            yield "data: [DONE]\n\n"
        except Exception as exc:
            logger.error(
                "chat | LLM error | provider=%s model=%s elapsed=%.2fs error=%s",
                settings.LLM_PROVIDER, settings.LLM_MODEL, time.monotonic() - t_llm, exc, exc_info=True,
            )
            yield f"data: {json.dumps({'type': 'error', 'message': str(exc)})}\n\n"
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
