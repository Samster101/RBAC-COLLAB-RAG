import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from api.routes.ingest import _run_doc_agent


class _AsyncContext:
    def __init__(self, value):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, exc_type, exc, traceback):
        return False


class DocAgentWorkspaceConfigTests(unittest.IsolatedAsyncioTestCase):
    async def test_uses_workspace_openai_key_and_model(self):
        config_db = AsyncMock()
        link_db = AsyncMock()
        runtime = MagicMock()
        runtime.openai_api_keys.return_value = ["workspace-openai-key"]
        runtime.get.return_value = "workspace-llm-model"
        llm = MagicMock()

        with (
            patch(
                "api.routes.ingest.SessionLocal",
                side_effect=[_AsyncContext(config_db), _AsyncContext(link_db)],
            ),
            patch(
                "api.routes.ingest.resolve_workspace_config",
                new=AsyncMock(return_value=runtime),
            ) as resolve_config,
            patch("api.routes.ingest.set_workspace_schema", new=AsyncMock()),
            patch(
                "adapters.llm.openai_adapter.OpenAIAdapter",
                return_value=llm,
            ) as adapter,
            patch(
                "core.pipeline.parser.parse_pdf",
                return_value=SimpleNamespace(title="Parsed title"),
            ),
            patch(
                "core.agent.doc_builder.build_document_markdown",
                new=AsyncMock(return_value="# Document"),
            ) as build_markdown,
            patch(
                "core.agent.page_placer.create_docmost_page",
                new=AsyncMock(return_value="page-id"),
            ),
        ):
            page_id = await _run_doc_agent(
                pdf_data=b"%PDF",
                filename="source.pdf",
                title=None,
                workspace_id="workspace-id",
                created_by="user-id",
                space_id="space-id",
                parent_page_id=None,
                document_id="document-id",
            )

        self.assertEqual(page_id, "page-id")
        resolve_config.assert_awaited_once_with(config_db, "workspace-id")
        adapter.assert_called_once_with(
            "workspace-openai-key", "workspace-llm-model"
        )
        build_markdown.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
