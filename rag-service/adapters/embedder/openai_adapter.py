import asyncio
from adapters.embedder.base import BaseEmbedder
from adapters.embedder.errors import EmbeddingProviderError
from core.log import get_logger

logger = get_logger(__name__)

_EMBED_MAX_CHARS = 8192 * 3  # conservative safety net (~3 chars/token)


class OpenAIEmbedder(BaseEmbedder):
    """OpenAI text-embedding-3-small/large.

    Uses the synchronous client via asyncio.to_thread() to avoid a macOS
    SSL-context hang that occurs when httpx initialises inside an already-running
    asyncio event loop (Python 3.13 + uvicorn).
    """

    def __init__(self, api_key: str | list[str], model: str = "text-embedding-3-small"):
        from openai import OpenAI

        keys = api_key if isinstance(api_key, list) else [api_key]
        self._api_keys = [key.strip() for key in keys if key and key.strip()]
        if not self._api_keys:
            raise EmbeddingProviderError(
                "OpenAI embeddings are not configured: OPENAI_API_KEY is missing",
                retryable=False,
                status_code=503,
            )
        self._clients = [
            OpenAI(api_key=key, timeout=30, max_retries=0)
            for key in self._api_keys
        ]
        self._model = model
        self._dim = 1536 if "small" in model else 3072

    def _is_insufficient_quota(self, exc: Exception) -> bool:
        body = getattr(exc, "body", None)
        if isinstance(body, dict):
            error = body.get("error")
            if isinstance(error, dict) and error.get("code") == "insufficient_quota":
                return True
        return "insufficient_quota" in str(exc)

    def _truncate(self, texts: list[str]) -> list[str]:
        result = []
        for t in texts:
            if len(t) > _EMBED_MAX_CHARS:
                logger.warning("embedder | truncating oversized chunk len=%d", len(t))
                t = t[:_EMBED_MAX_CHARS]
            result.append(t)
        return result

    def _embed_sync(self, texts: list[str]) -> list[list[float]]:
        from openai import (
            APIConnectionError,
            APIStatusError,
            AuthenticationError,
            BadRequestError,
            PermissionDeniedError,
            RateLimitError,
        )

        texts = self._truncate(texts)
        last_error: Exception | None = None
        exhausted_keys = 0

        for client in self._clients:
            try:
                response = client.embeddings.create(input=texts, model=self._model)
                return [item.embedding for item in response.data]
            except RateLimitError as exc:
                last_error = exc
                if self._is_insufficient_quota(exc):
                    exhausted_keys += 1
                    continue
                raise EmbeddingProviderError(
                    "OpenAI embeddings are temporarily rate limited. Try again later.",
                    retryable=True,
                    status_code=503,
                ) from exc
            except (AuthenticationError, PermissionDeniedError) as exc:
                last_error = exc
                exhausted_keys += 1
                continue
            except BadRequestError as exc:
                raise EmbeddingProviderError(
                    f"OpenAI embeddings rejected the request: {exc}",
                    retryable=False,
                    status_code=400,
                ) from exc
            except APIConnectionError as exc:
                raise EmbeddingProviderError(
                    "OpenAI embeddings are unreachable. Try again later.",
                    retryable=True,
                    status_code=503,
                ) from exc
            except APIStatusError as exc:
                raise EmbeddingProviderError(
                    f"OpenAI embeddings failed with status {exc.status_code}. Try again later.",
                    retryable=True,
                    status_code=503,
                ) from exc

        if exhausted_keys:
            raise EmbeddingProviderError(
                "OpenAI embeddings are unavailable: all configured API keys are invalid, unauthorized, or out of quota.",
                retryable=False,
                status_code=503,
            ) from last_error

        raise EmbeddingProviderError(
            "OpenAI embeddings failed before a request could be sent.",
            retryable=True,
            status_code=503,
        ) from last_error

    async def embed(self, texts: list[str]) -> list[list[float]]:
        return await asyncio.to_thread(self._embed_sync, texts)

    @property
    def dimension(self) -> int:
        return self._dim
