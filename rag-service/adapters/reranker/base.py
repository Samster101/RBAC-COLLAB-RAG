from abc import ABC, abstractmethod


class BaseReranker(ABC):
    @abstractmethod
    async def rerank(self, query: str, texts: list[str]) -> list[tuple[int, float]]:
        """
        Score each (query, text) pair.
        Returns list of (original_index, score) sorted by score descending.
        """
