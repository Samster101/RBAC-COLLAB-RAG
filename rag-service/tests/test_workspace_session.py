import unittest
from unittest.mock import Mock

from db.connection import (
    WorkspaceSession,
    _WORKSPACE_SCHEMA_INFO_KEY,
    _set_workspace_search_path,
)


class WorkspaceSessionTests(unittest.TestCase):
    def test_applies_workspace_search_path_at_transaction_start(self):
        session = WorkspaceSession()
        session.info[_WORKSPACE_SCHEMA_INFO_KEY] = (
            "ws_019eec7a_9622_71aa_abb9_90ba5fae0ecb"
        )
        connection = Mock()

        _set_workspace_search_path(session, None, connection)

        connection.execute.assert_called_once()
        statement = str(connection.execute.call_args.args[0])
        self.assertEqual(
            statement,
            "SET LOCAL search_path TO "
            "ws_019eec7a_9622_71aa_abb9_90ba5fae0ecb, public",
        )

    def test_leaves_unscoped_sessions_on_default_search_path(self):
        session = WorkspaceSession()
        connection = Mock()

        _set_workspace_search_path(session, None, connection)

        connection.execute.assert_not_called()


if __name__ == "__main__":
    unittest.main()
