from dataclasses import dataclass, field
from core.log import get_logger
from core.pipeline.parser import ParsedPDF, ParsedBlock

logger = get_logger(__name__)

SMALL_CHUNK_TOKENS = 256
PARENT_CHUNK_TOKENS = 1024
OVERLAP_TOKENS = 32

# Rough chars-per-token estimate — conservative to stay well under OpenAI's 8192-token embedding limit
CHARS_PER_TOKEN = 3


@dataclass
class Chunk:
    content: str
    section_path: list[str]
    page_number: int
    start_char: int
    end_char: int
    token_count: int
    is_parent: bool
    metadata: dict = field(default_factory=dict)
    # filled in after DB insert
    parent_chunk_id: str | None = None


def _estimate_tokens(text: str) -> int:
    return max(1, len(text) // CHARS_PER_TOKEN)


def _split_text(text: str, max_tokens: int, overlap_tokens: int) -> list[str]:
    """Split text into overlapping windows by estimated token count."""
    max_chars = max_tokens * CHARS_PER_TOKEN
    overlap_chars = min(overlap_tokens * CHARS_PER_TOKEN, max_chars - 1)
    if len(text) <= max_chars:
        return [text]

    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = start + max_chars
        chunk = text[start:end]
        # Try to break on a sentence boundary
        last_period = chunk.rfind(". ")
        if last_period > max_chars // 2:
            chunk = chunk[: last_period + 1]

        stripped = chunk.strip()
        if stripped:
            chunks.append(stripped)

        next_start = start + len(chunk) - overlap_chars
        if end >= len(text) or next_start <= start:
            break
        start = next_start
    return [c for c in chunks if c]


def chunk_document(parsed: ParsedPDF) -> list[Chunk]:
    """
    Hierarchical small-to-big chunking:
    1. Build parent chunks (~1024 tokens) per section — returned as context to LLM
    2. Split each parent into small chunks (~256 tokens) — used for retrieval
    Small chunks store a reference to their parent so the full section can be returned.
    """
    chunks: list[Chunk] = []
    current_section: list[str] = []     # heading breadcrumb
    current_parent_text = ""
    current_parent_start = 0
    current_page = 1
    char_offset = 0

    def flush_parent() -> Chunk | None:
        nonlocal current_parent_text, current_parent_start
        text = current_parent_text.strip()
        if not text:
            return None
        parent = Chunk(
            content=text,
            section_path=list(current_section),
            page_number=current_page,
            start_char=current_parent_start,
            end_char=current_parent_start + len(text),
            token_count=_estimate_tokens(text),
            is_parent=True,
        )
        current_parent_text = ""
        current_parent_start = char_offset
        return parent

    def emit_small_chunks(parent: Chunk) -> list[Chunk]:
        parts = _split_text(parent.content, SMALL_CHUNK_TOKENS, OVERLAP_TOKENS)
        result: list[Chunk] = []
        offset = parent.start_char
        for part in parts:
            result.append(Chunk(
                content=part,
                section_path=parent.section_path,
                page_number=parent.page_number,
                start_char=offset,
                end_char=offset + len(part),
                token_count=_estimate_tokens(part),
                is_parent=False,
                metadata={"is_split": len(parts) > 1},
            ))
            offset += len(part) - (OVERLAP_TOKENS * CHARS_PER_TOKEN)
        return result

    for block in parsed.blocks:
        char_offset += len(block.text)
        current_page = block.page_number

        if block.block_type == "heading":
            # Flush accumulated parent before starting a new section
            parent = flush_parent()
            if parent:
                chunks.append(parent)
                small = emit_small_chunks(parent)
                chunks.extend(small)

            # Update breadcrumb: truncate at this level and append
            level = block.heading_level
            current_section = current_section[: level - 1] + [block.text]
            current_parent_start = char_offset
        else:
            current_parent_text += block.text + "\n"
            # Flush if parent chunk has grown too large
            if _estimate_tokens(current_parent_text) >= PARENT_CHUNK_TOKENS:
                parent = flush_parent()
                if parent:
                    chunks.append(parent)
                    small = emit_small_chunks(parent)
                    chunks.extend(small)

    # Flush remaining content
    parent = flush_parent()
    if parent:
        chunks.append(parent)
        chunks.extend(emit_small_chunks(parent))

    # Assign sequential chunk_index (used for ordering in DB)
    for i, c in enumerate(chunks):
        c.metadata["chunk_index"] = i

    small = [c for c in chunks if not c.is_parent]
    parents = [c for c in chunks if c.is_parent]
    unique_sections = len({"|".join(c.section_path) for c in parents})
    logger.debug(
        "chunker | done | parents=%d small=%d sections=%d total_chunks=%d",
        len(parents), len(small), unique_sections, len(chunks),
    )

    return chunks
