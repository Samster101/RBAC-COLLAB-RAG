import hmac

from fastapi import Header, HTTPException

from config import settings


async def require_internal_token(
    x_internal_rag_token: str | None = Header(default=None),
) -> None:
    """Authenticate inbound service-to-service requests.

    Docmost (and the bulk-sync tooling) sends the shared secret as the
    X-Internal-RAG-Token header. The comparison is constant-time to avoid
    leaking the token through timing. Applied to every functional route;
    liveness/readiness probes are intentionally left open.
    """
    expected = settings.RAG_INTERNAL_TOKEN
    if not expected:
        # Misconfiguration rather than an auth failure — surface it distinctly.
        raise HTTPException(
            status_code=503,
            detail="RAG_INTERNAL_TOKEN is not configured on the RAG service",
        )

    provided = x_internal_rag_token or ""
    if not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Invalid or missing internal token")
