import unittest
from unittest.mock import AsyncMock, Mock, patch

from api.routes.ingest import delete_page, delete_space


class DeletePageEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def _call(self, rowcount: int):
        db = AsyncMock()
        result = Mock()
        result.rowcount = rowcount
        db.execute.return_value = result

        with patch(
            "api.routes.ingest.set_workspace_schema", new=AsyncMock()
        ) as set_schema:
            response = await delete_page(
                page_id="page-123",
                workspace_id="ws-abc",
                db=db,
            )
        return response, db, set_schema

    async def test_deletes_documents_for_page_and_reports_count(self):
        response, db, set_schema = await self._call(rowcount=3)

        # Schema is scoped to the workspace before the delete runs.
        set_schema.assert_awaited_once_with(db, "ws-abc")

        # The delete targets rag_documents by page id + workspace id.
        sql = str(db.execute.await_args.args[0])
        params = db.execute.await_args.args[1]
        self.assertIn("DELETE FROM rag_documents", sql)
        self.assertIn("docmost_page_id", sql)
        self.assertEqual(params, {"pid": "page-123", "wid": "ws-abc"})

        db.commit.assert_awaited_once()
        self.assertEqual(response.page_id, "page-123")
        self.assertEqual(response.deleted, 3)

    async def test_idempotent_when_page_not_indexed(self):
        # A page that was never indexed (or already deleted) deletes 0 rows and
        # still succeeds, so repeated soft-delete / permanent-delete events are
        # harmless no-ops.
        response, db, _ = await self._call(rowcount=0)

        db.commit.assert_awaited_once()
        self.assertEqual(response.deleted, 0)


class DeleteSpaceEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def _call(self, rowcount: int):
        db = AsyncMock()
        result = Mock()
        result.rowcount = rowcount
        db.execute.return_value = result

        with patch(
            "api.routes.ingest.set_workspace_schema", new=AsyncMock()
        ) as set_schema:
            response = await delete_space(
                space_id="space-9",
                workspace_id="ws-abc",
                db=db,
            )
        return response, db, set_schema

    async def test_deletes_all_documents_for_space(self):
        response, db, set_schema = await self._call(rowcount=12)

        set_schema.assert_awaited_once_with(db, "ws-abc")

        # Deletes by space_id within the workspace schema — chunks/jobs/access
        # cascade in-schema; never relies on a cross-schema FK from public.spaces.
        sql = str(db.execute.await_args.args[0])
        params = db.execute.await_args.args[1]
        self.assertIn("DELETE FROM rag_documents", sql)
        self.assertIn("space_id", sql)
        self.assertEqual(params, {"sid": "space-9", "wid": "ws-abc"})

        db.commit.assert_awaited_once()
        self.assertEqual(response.space_id, "space-9")
        self.assertEqual(response.deleted, 12)

    async def test_idempotent_when_space_has_nothing_indexed(self):
        response, db, _ = await self._call(rowcount=0)

        db.commit.assert_awaited_once()
        self.assertEqual(response.deleted, 0)


if __name__ == "__main__":
    unittest.main()
