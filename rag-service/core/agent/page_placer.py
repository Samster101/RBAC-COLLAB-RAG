"""
Create a Docmost page from Markdown content via the Docmost internal API.
The rag-service calls this after the document agent builds the page content.
Docmost accepts Markdown input and converts it server-side to TipTap JSON.
"""
import httpx


async def create_docmost_page(
    docmost_base_url: str,
    internal_token: str,
    *,
    workspace_id: str,
    actor_user_id: str,
    space_id: str,
    title: str,
    markdown: str,
    parent_page_id: str | None = None,
) -> str:
    """
    Create a page in Docmost via the internal API.
    Returns the created page ID.
    """
    if not internal_token.strip():
        raise RuntimeError(
            "DOCMOST_INTERNAL_TOKEN is required when build_page=true. "
            "Set it to the shared internal RAG token configured in Docmost as RAG_INTERNAL_TOKEN."
        )

    headers = {
        "X-Internal-RAG-Token": internal_token.strip(),
        "Content-Type": "application/json",
    }

    payload: dict = {
        "title": title,
        "content": markdown,
        "format": "markdown",
        "spaceId": space_id,
        "workspaceId": workspace_id,
        "actorUserId": actor_user_id,
    }
    if parent_page_id:
        payload["parentPageId"] = parent_page_id

    async with httpx.AsyncClient(timeout=30) as client:
        res = await client.post(
            f"{docmost_base_url.rstrip('/')}/api/internal/rag/pages/create",
            json=payload,
            headers=headers,
        )

    if res.status_code not in (200, 201):
        raise RuntimeError(
            f"Docmost page creation failed ({res.status_code}): {res.text[:300]}"
        )

    data = res.json()
    # Docmost returns the page object; extract the ID
    page_id = data.get("id") or data.get("data", {}).get("id")
    if not page_id:
        raise RuntimeError(f"Docmost page created but no id in response: {data}")

    return page_id


async def update_docmost_page(
    docmost_base_url: str,
    internal_token: str,
    *,
    page_id: str,
    workspace_id: str,
    actor_user_id: str,
    title: str,
    markdown: str,
) -> str:
    """
    Update the content of an existing Docmost page (used for page_pdf nodes
    that should write their content into the parent folder's page).
    Returns the page ID.
    """
    if not internal_token.strip():
        raise RuntimeError("DOCMOST_INTERNAL_TOKEN is required when build_page=true.")

    headers = {
        "X-Internal-RAG-Token": internal_token.strip(),
        "Content-Type": "application/json",
    }

    payload = {
        "pageId": page_id,
        "workspaceId": workspace_id,
        "actorUserId": actor_user_id,
        "title": title,
        "content": markdown,
        "format": "markdown",
    }

    async with httpx.AsyncClient(timeout=30) as client:
        res = await client.post(
            f"{docmost_base_url.rstrip('/')}/api/internal/rag/pages/update",
            json=payload,
            headers=headers,
        )

    if res.status_code not in (200, 201):
        raise RuntimeError(
            f"Docmost page update failed ({res.status_code}): {res.text[:300]}"
        )

    return page_id
