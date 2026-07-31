"""
Workspace provisioning endpoint.
Called by NestJS when a workspace is created to set up its isolated schema.
"""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from db.connection import ensure_workspace_schema, get_db
from core.log import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/workspace", tags=["workspace"])


@router.post("/{workspace_id}/provision", status_code=201)
async def provision_workspace(
    workspace_id: str,
    db: AsyncSession = Depends(get_db),
):
    """
    Create an isolated Postgres schema for the workspace with all required RAG tables.
    Idempotent; safe to call multiple times.
    """
    try:
        schema = await ensure_workspace_schema(db, workspace_id)
        await db.commit()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        await db.rollback()
        logger.error(
            "workspace provision failed | workspace=%s error=%s",
            workspace_id,
            exc,
            exc_info=True,
        )
        raise HTTPException(status_code=500, detail=f"Schema provisioning failed: {exc}")

    logger.info("workspace provisioned | workspace=%s schema=%s", workspace_id, schema)
    return {"workspace_id": workspace_id, "schema": schema, "status": "provisioned"}
