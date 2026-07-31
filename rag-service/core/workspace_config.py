from dataclasses import dataclass

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from config import settings


RAG_CONFIG_KEYS = (
    "OPENAI_API_KEY",
    "COHERE_API_KEY",
    "EMBEDDER_MODEL",
    "LLM_MODEL",
    "RERANKER_BACKEND",
    "TOP_K_RERANK",
)


@dataclass(frozen=True)
class WorkspaceRuntimeConfig:
    values: dict[str, str]

    def get(self, key: str) -> str:
        return self.values[key]

    def get_int(self, key: str) -> int:
        return int(self.values[key])

    def openai_api_keys(self) -> list[str]:
        override = self.values.get("OPENAI_API_KEY", "").strip()
        return [override] if override else settings.openai_api_keys()


def _encryption_key() -> bytes:
    if not settings.APP_SECRET:
        raise RuntimeError(
            "APP_SECRET is required to decrypt workspace configuration"
        )
    return HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=b"docmost-workspace-config",
        info=b"encryption-key-v1",
    ).derive(settings.APP_SECRET.encode("utf-8"))


def _decrypt(workspace_id: str, key: str, row) -> str:
    if row.encryption_key_version != 1:
        raise RuntimeError(
            f"Unsupported workspace configuration key version: {row.encryption_key_version}"
        )
    aad = f"workspace:{workspace_id}:config:{key}".encode("utf-8")
    ciphertext_and_tag = bytes(row.encrypted_value) + bytes(row.auth_tag)
    plaintext = AESGCM(_encryption_key()).decrypt(
        bytes(row.initialization_vector), ciphertext_and_tag, aad
    )
    return plaintext.decode("utf-8")


async def resolve_workspace_config(
    db: AsyncSession, workspace_id: str
) -> WorkspaceRuntimeConfig:
    result = await db.execute(
        text(
            """
            SELECT key, encrypted_value, initialization_vector, auth_tag,
                   encryption_key_version
            FROM public.workspace_config
            WHERE workspace_id = :workspace_id AND key = ANY(:keys)
            """
        ),
        {"workspace_id": workspace_id, "keys": list(RAG_CONFIG_KEYS)},
    )
    overrides = {
        row.key: _decrypt(workspace_id, row.key, row)
        for row in result.fetchall()
    }
    values = {
        "OPENAI_API_KEY": overrides.get("OPENAI_API_KEY", settings.OPENAI_API_KEY),
        "COHERE_API_KEY": overrides.get("COHERE_API_KEY", settings.COHERE_API_KEY),
        "EMBEDDER_MODEL": overrides.get("EMBEDDER_MODEL", settings.EMBEDDER_MODEL),
        "LLM_MODEL": overrides.get("LLM_MODEL", settings.LLM_MODEL),
        "RERANKER_BACKEND": overrides.get("RERANKER_BACKEND", settings.RERANKER_BACKEND),
        "TOP_K_RERANK": overrides.get("TOP_K_RERANK", str(settings.TOP_K_RERANK)),
    }
    return WorkspaceRuntimeConfig(values)


async def get_workspace_embedder(db: AsyncSession, workspace_id: str):
    runtime = await resolve_workspace_config(db, workspace_id)
    keys = runtime.openai_api_keys()
    if not keys:
        raise RuntimeError("OpenAI API key is not configured for this workspace")
    from adapters.embedder.openai_adapter import OpenAIEmbedder
    return OpenAIEmbedder(keys, runtime.get("EMBEDDER_MODEL"))
