import unittest

from core.agent.doc_builder import build_document_markdown
from core.pipeline.parser import ParsedBlock, ParsedPDF


class FakeLLM:
    def __init__(self, response: str):
        self.response = response

    async def stream_chat(self, messages, system=None):
        midpoint = len(self.response) // 2
        yield self.response[:midpoint]
        yield self.response[midpoint:]


class BuildDocumentMarkdownTests(unittest.IsolatedAsyncioTestCase):
    def parsed_pdf(self) -> ParsedPDF:
        return ParsedPDF(
            title="Reference",
            blocks=[
                ParsedBlock(
                    text="Reference Link",
                    block_type="heading",
                    heading_level=2,
                    page_number=1,
                )
            ],
            page_count=1,
        )

    async def test_removes_markdown_fence_wrapping_entire_response(self):
        response = (
            "```markdown\n"
            "## Reference Link\n\n"
            '<a href="/p/qiFW5QikQi" data-internal="true">Reference</a>\n'
            "```"
        )

        result = await build_document_markdown(self.parsed_pdf(), FakeLLM(response))

        self.assertEqual(
            result,
            "## Reference Link\n\n"
            '<a href="/p/qiFW5QikQi" data-internal="true">Reference</a>',
        )

    async def test_preserves_code_fences_that_are_document_content(self):
        response = "Example:\n\n```python\nprint('hello')\n```"

        result = await build_document_markdown(self.parsed_pdf(), FakeLLM(response))

        self.assertEqual(result, response)


if __name__ == "__main__":
    unittest.main()
