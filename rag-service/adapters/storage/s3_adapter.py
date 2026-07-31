import asyncio
import io
from functools import partial
import boto3
from adapters.storage.base import BaseStorageAdapter


class S3Adapter(BaseStorageAdapter):
    """AWS S3 adapter — also works for GCS via S3 interop and any S3-compatible API."""

    def __init__(self, bucket: str, region: str, endpoint_url: str | None = None):
        self._bucket = bucket
        self._region = region
        kwargs = {"region_name": region}
        if endpoint_url:
            kwargs["endpoint_url"] = endpoint_url
        self._s3 = boto3.client("s3", **kwargs)

    async def upload(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(
            None,
            partial(
                self._s3.put_object,
                Bucket=self._bucket,
                Key=key,
                Body=data,
                ContentType=content_type,
            ),
        )
        return key

    async def download(self, key: str) -> bytes:
        loop = asyncio.get_event_loop()
        response = await loop.run_in_executor(
            None, partial(self._s3.get_object, Bucket=self._bucket, Key=key)
        )
        return response["Body"].read()

    async def delete(self, key: str) -> None:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(
            None, partial(self._s3.delete_object, Bucket=self._bucket, Key=key)
        )

    def public_url(self, key: str) -> str:
        return f"https://{self._bucket}.s3.{self._region}.amazonaws.com/{key}"

    async def health_check(self) -> bool:
        loop = asyncio.get_event_loop()
        try:
            await loop.run_in_executor(
                None, partial(self._s3.head_bucket, Bucket=self._bucket)
            )
            return True
        except Exception:
            return False
