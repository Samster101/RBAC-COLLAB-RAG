import unittest
from unittest.mock import AsyncMock, Mock, patch

from core.pipeline.ingest import (
    complete_ingest,
    delete_ingest_source,
    enqueue_pdf_ingest,
    ingest_pdf,
)
from core.queue.worker import _cleanup_sources_once


class _AsyncContext:
    def __init__(self, value):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, exc_type, exc, traceback):
        return False


class DeleteIngestSourceTests(unittest.IsolatedAsyncioTestCase):
    async def test_deletes_object_then_clears_database_pointer(self):
        db = AsyncMock()
        db.add = Mock()
        storage = AsyncMock()

        await delete_ingest_source(
            db,
            storage,
            workspace_id="workspace-id",
            doc_id="document-id",
            storage_key="pdfs/document-id/source.pdf",
        )

        storage.delete.assert_awaited_once_with("pdfs/document-id/source.pdf")
        statements = [str(call.args[0]) for call in db.execute.await_args_list]
        self.assertTrue(any("storage_key = NULL" in sql for sql in statements))
        self.assertTrue(any("rag_source_cleanup_queue" in sql for sql in statements))
        self.assertEqual(db.commit.await_count, 2)
        db.rollback.assert_not_awaited()

    async def test_retries_transient_delete_failure(self):
        db = AsyncMock()
        db.add = Mock()
        storage = AsyncMock()
        storage.delete.side_effect = [OSError("temporary"), None]

        with patch("core.pipeline.ingest.asyncio.sleep", new=AsyncMock()) as sleep:
            await delete_ingest_source(
                db,
                storage,
                workspace_id="workspace-id",
                doc_id="document-id",
                storage_key="pdfs/document-id/source.pdf",
            )

        self.assertEqual(storage.delete.await_count, 2)
        db.rollback.assert_awaited_once()
        sleep.assert_awaited_once_with(1)
        self.assertEqual(db.commit.await_count, 2)

    async def test_preserves_database_pointer_when_delete_never_succeeds(self):
        db = AsyncMock()
        storage = AsyncMock()
        storage.delete.side_effect = OSError("unavailable")

        with patch("core.pipeline.ingest.asyncio.sleep", new=AsyncMock()):
            with self.assertRaisesRegex(RuntimeError, "after 3 attempts"):
                await delete_ingest_source(
                    db,
                    storage,
                    workspace_id="workspace-id",
                    doc_id="document-id",
                    storage_key="pdfs/document-id/source.pdf",
                )

        self.assertEqual(storage.delete.await_count, 3)
        statements = [str(call.args[0]) for call in db.execute.await_args_list]
        self.assertTrue(any("INSERT INTO public.rag_source_cleanup_queue" in sql for sql in statements))
        self.assertEqual(db.rollback.await_count, 3)
        db.commit.assert_awaited_once()


class EnqueuePdfCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def test_synchronous_database_failure_after_upload_deletes_source(self):
        db = AsyncMock()
        db.add = Mock()
        storage = AsyncMock()
        embedder = AsyncMock()
        db.execute.side_effect = [None, RuntimeError("database unavailable"), None, None, None]

        with self.assertRaisesRegex(RuntimeError, "database unavailable"):
            await ingest_pdf(
                db,
                storage,
                embedder,
                pdf_data=b"pdf",
                filename="source.pdf",
                workspace_id="00000000-0000-0000-0000-000000000001",
                space_id=None,
                created_by=None,
            )

        storage.upload.assert_awaited_once()
        storage.delete.assert_awaited_once()
        self.assertGreaterEqual(db.rollback.await_count, 1)

    async def test_database_failure_after_upload_deletes_source(self):
        db = AsyncMock()
        db.add = Mock()
        storage = AsyncMock()
        db.execute.side_effect = [None, RuntimeError("database unavailable"), None, None, None]

        with self.assertRaisesRegex(RuntimeError, "database unavailable"):
            await enqueue_pdf_ingest(
                db,
                storage,
                pdf_data=b"pdf",
                filename="source.pdf",
                workspace_id="00000000-0000-0000-0000-000000000001",
                space_id=None,
                created_by=None,
            )

        storage.upload.assert_awaited_once()
        storage.delete.assert_awaited_once()
        self.assertGreaterEqual(db.rollback.await_count, 1)


class SourceCleanupWorkerTests(unittest.IsolatedAsyncioTestCase):
    async def test_processes_due_cleanup_intent(self):
        query_db = AsyncMock()
        cleanup_db = AsyncMock()
        result = Mock()
        result.mappings.return_value.all.return_value = [{
            "storage_key": "pdfs/document-id/source.pdf",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "document_id": "00000000-0000-0000-0000-000000000002",
            "attempt_count": 3,
        }]
        query_db.execute.return_value = result
        sessions = Mock(side_effect=[
            _AsyncContext(query_db),
            _AsyncContext(cleanup_db),
        ])
        storage = AsyncMock()

        with (
            patch("core.queue.worker.SessionLocal", sessions),
            patch("core.queue.worker.set_workspace_schema", new=AsyncMock()) as set_schema,
        ):
            cleaned = await _cleanup_sources_once(storage)

        self.assertEqual(cleaned, 1)
        storage.delete.assert_awaited_once_with("pdfs/document-id/source.pdf")
        set_schema.assert_awaited_once_with(
            cleanup_db, "00000000-0000-0000-0000-000000000001"
        )
        statements = [str(call.args[0]) for call in cleanup_db.execute.await_args_list]
        self.assertTrue(any("storage_key = NULL" in sql for sql in statements))
        self.assertTrue(any("DELETE FROM public.rag_source_cleanup_queue" in sql for sql in statements))


class CompleteIngestTests(unittest.IsolatedAsyncioTestCase):
    async def test_replacement_deletes_old_document_before_marking_new_ready(self):
        db = AsyncMock()

        await complete_ingest(
            db,
            doc_id="new-document-id",
            job_id="new-job-id",
            replace_document_id="old-document-id",
            workspace_id="workspace-id",
        )

        statements = [str(call.args[0]) for call in db.execute.await_args_list]
        self.assertIn("DELETE FROM rag_documents", statements[0])
        self.assertIn("status='ready'", statements[1])
        self.assertEqual(
            db.execute.await_args_list[0].args[1],
            {"old_did": "old-document-id", "wid": "workspace-id"},
        )
        db.commit.assert_awaited_once()

    async def test_non_replacement_does_not_delete_a_document(self):
        db = AsyncMock()

        await complete_ingest(db, doc_id="document-id", job_id="job-id")

        statements = [str(call.args[0]) for call in db.execute.await_args_list]
        self.assertFalse(any("DELETE FROM rag_documents" in sql for sql in statements))
        db.commit.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
