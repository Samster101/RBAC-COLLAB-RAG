import httpx
from adapters.reranker.base import BaseReranker


class CohereReranker(BaseReranker):
    """Cohere Rerank API via direct HTTP — no SDK, no heavy transitive deps."""

    def __init__(self, api_key: str, model: str = "rerank-english-v3.0"):
        self._api_key = api_key
        self._model = model
        self._url = "https://api.cohere.com/v2/rerank"

    async def rerank(self, query: str, texts: list[str]) -> list[tuple[int, float]]:
        async with httpx.AsyncClient() as client:
            response = await client.post(
                self._url,
                headers={"Authorization": f"Bearer {self._api_key}"},
                json={"model": self._model, "query": query, "documents": texts},
                timeout=30.0,
            )
            response.raise_for_status()

        results = response.json()["results"]
        return sorted(
            [(r["index"], r["relevance_score"]) for r in results],
            key=lambda x: x[1],
            reverse=True,
        )
