from dataclasses import dataclass, field


@dataclass
class ParsedBlock:
    text: str
    block_type: str          # "heading" | "paragraph" | "table" | "list_item" | "code"
    heading_level: int       # 1-6 for headings, 0 otherwise
    page_number: int
    bbox: tuple[float, float, float, float] | None = None


@dataclass
class ParsedPDF:
    title: str
    blocks: list[ParsedBlock] = field(default_factory=list)
    page_count: int = 0
    metadata: dict = field(default_factory=dict)


def parse_pdf(data: bytes, filename: str = "document.pdf") -> ParsedPDF:
    """
    Parse a PDF into structured blocks using PyMuPDF.
    Heuristically detects headings by font size relative to body text.
    """
    import fitz  # PyMuPDF

    doc = fitz.open(stream=data, filetype="pdf")
    blocks: list[ParsedBlock] = []

    # Collect all font sizes to determine body font size
    all_sizes: list[float] = []
    for page in doc:
        for block in page.get_text("dict")["blocks"]:
            if block["type"] != 0:
                continue
            for line in block["lines"]:
                for span in line["spans"]:
                    all_sizes.append(span["size"])

    if not all_sizes:
        doc.close()
        return ParsedPDF(title=filename, page_count=len(doc))

    all_sizes.sort()
    # Body size = median font size
    body_size = all_sizes[len(all_sizes) // 2]

    for page_num, page in enumerate(doc, start=1):
        raw_blocks = page.get_text("dict")["blocks"]
        for block in raw_blocks:
            if block["type"] != 0:
                continue  # skip images

            text_parts: list[str] = []
            max_size = 0.0
            for line in block["lines"]:
                line_text = ""
                for span in line["spans"]:
                    line_text += span["text"]
                    if span["size"] > max_size:
                        max_size = span["size"]
                text_parts.append(line_text.strip())

            full_text = " ".join(t for t in text_parts if t)
            if not full_text.strip():
                continue

            # Classify block type by font size ratio
            ratio = max_size / body_size if body_size else 1.0
            if ratio >= 1.5:
                btype, level = "heading", 1
            elif ratio >= 1.3:
                btype, level = "heading", 2
            elif ratio >= 1.15:
                btype, level = "heading", 3
            else:
                btype, level = "paragraph", 0

            x0, y0, x1, y1 = block["bbox"]
            blocks.append(ParsedBlock(
                text=full_text,
                block_type=btype,
                heading_level=level,
                page_number=page_num,
                bbox=(x0, y0, x1, y1),
            ))

    # Use first H1 or filename as title
    title = filename
    for b in blocks:
        if b.block_type == "heading" and b.heading_level == 1:
            title = b.text
            break

    meta = {
        "original_filename": filename,
        "page_count": len(doc),
    }
    doc.close()
    return ParsedPDF(title=title, blocks=blocks, page_count=meta["page_count"], metadata=meta)
