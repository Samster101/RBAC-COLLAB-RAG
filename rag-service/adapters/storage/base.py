from abc import ABC, abstractmethod


class BaseStorageAdapter(ABC):
    @abstractmethod
    async def upload(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        """Upload bytes and return the storage key."""

    @abstractmethod
    async def download(self, key: str) -> bytes:
        """Download and return raw bytes for a given key."""

    @abstractmethod
    async def delete(self, key: str) -> None:
        """Delete an object by key."""

    @abstractmethod
    def public_url(self, key: str) -> str:
        """Return a URL that can be used to reference the object."""

    @abstractmethod
    async def health_check(self) -> bool:
        """Return True if the backing object store is reachable."""
