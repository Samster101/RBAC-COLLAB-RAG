"""
PDF → Docmost-compatible Markdown via LLM.

Strategy:
- Process the parsed PDF section by section to stay within context limits
- Ask the LLM to clean up and structure each section as Markdown
- Reassemble into a single document
- The output is valid Markdown that Docmost can import as a page
"""
import re

from core.pipeline.parser import ParsedPDF, ParsedBlock
from adapters.llm.base import BaseLLM

_SECTION_SYSTEM = """You are a technical document formatter.
Convert the raw extracted PDF text below into clean Markdown.
Rules:
- Preserve the heading hierarchy exactly as given
- Preserve all tables as Markdown tables
- Preserve numbered and bulleted lists
- Preserve every &%Page Name%& page-reference token exactly, including its delimiters
- Remove page numbers, headers, and footers
- Replace figure references with [Figure: <description>] on its own line
- Output ONLY the Markdown, no preamble or explanation"""

_SECTION_USER = """Format this PDF section as Markdown:

{text}"""

# Chars per LLM call — keeps prompts manageable
MAX_SECTION_CHARS = 6000

_MARKDOWN_FENCE_RE = re.compile(
    r"\A\s*```(?:markdown|md)?[ \t]*\r?\n(?P<content>[\s\S]*?)\r?\n```[ \t]*\s*\Z",
    re.IGNORECASE,
)


def _strip_markdown_wrapper(value: str) -> str:
    """Remove a code fence only when it wraps the entire LLM response."""
    match = _MARKDOWN_FENCE_RE.fullmatch(value)
    return (match.group("content") if match else value).strip()


async def build_document_markdown(parsed: ParsedPDF, llm: BaseLLM) -> str:
    """
    Convert a ParsedPDF into a clean Markdown document by processing
    sections through the LLM. Falls back to raw text if LLM fails.
    """
    # Group blocks into sections (split on H1/H2 headings)
    sections: list[list[ParsedBlock]] = []
    current: list[ParsedBlock] = []

    for block in parsed.blocks:
        if block.block_type == "heading" and block.heading_level <= 2 and current:
            sections.append(current)
            current = [block]
        else:
            current.append(block)
    if current:
        sections.append(current)

    if not sections:
        return f"# {parsed.title}\n\n*No content extracted.*"

    parts: list[str] = []
    for section in sections:
        raw = "\n\n".join(b.text for b in section)
        if not raw.strip():
            continue

        # Split large sections to avoid context overflow
        chunks = [raw[i : i + MAX_SECTION_CHARS] for i in range(0, len(raw), MAX_SECTION_CHARS)]

        for chunk in chunks:
            try:
                response_parts: list[str] = []
                async for delta in llm.stream_chat(
                    [{"role": "user", "content": _SECTION_USER.format(text=chunk)}],
                    system=_SECTION_SYSTEM,
                ):
                    response_parts.append(delta)
                parts.append(_strip_markdown_wrapper("".join(response_parts)))
            except Exception:
                # On LLM failure, include raw text so document isn't lost
                parts.append(chunk.strip())

    return "\n\n".join(parts)
