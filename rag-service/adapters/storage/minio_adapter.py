import io
import asyncio
from functools import partial
from minio import Minio
from minio.error import S3Error
from adapters.storage.base import BaseStorageAdapter


class MinIOAdapter(BaseStorageAdapter):
    def __init__(self, endpoint: str, access_key: str, secret_key: str, bucket: str):
        # Strip http/https scheme — Minio client takes host:port only
        host = endpoint.replace("http://", "").replace("https://", "")
        secure = endpoint.startswith("https://")
        self._client = Minio(host, access_key=access_key, secret_key=secret_key, secure=secure)
        self._bucket = bucket
        self._ensure_bucket()

    def _ensure_bucket(self) -> None:
        if not self._client.bucket_exists(self._bucket):
            self._client.make_bucket(self._bucket)

    async def upload(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(
            None,
            partial(
                self._client.put_object,
                self._bucket, key, io.BytesIO(data), len(data),
                content_type=content_type,
            ),
        )
        return key

    async def download(self, key: str) -> bytes:
        loop = asyncio.get_event_loop()
        response = await loop.run_in_executor(
            None, partial(self._client.get_object, self._bucket, key)
        )
        data = response.read()
        response.close()
        response.release_conn()
        return data

    async def delete(self, key: str) -> None:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(
            None, partial(self._client.remove_object, self._bucket, key)
        )

    def public_url(self, key: str) -> str:
        return f"{self._client._base_url}/{self._bucket}/{key}"

    async def health_check(self) -> bool:
        loop = asyncio.get_event_loop()
        try:
            await loop.run_in_executor(
                None, partial(self._client.bucket_exists, self._bucket)
            )
            return True
        except Exception:
            return False
