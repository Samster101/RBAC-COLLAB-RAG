import { Injectable, Logger } from '@nestjs/common';
import { FsNode } from '@docmost/db/types/entity.types';
import { DeltaUpdate, NodeType, ScaffoldEntry } from '../types/file-system.types';

export interface DeltaResult {
  addFolders: ScaffoldEntry[];
  addPdfs: ScaffoldEntry[];
  removes: FsNode[];
  updates: DeltaUpdate[];
  replacePdfs: Array<{ node: FsNode; entry: ScaffoldEntry }>;
}

/**
 * Pure diff between the current DB tree state and an incoming scaffold.
 * No DB calls — takes pre-loaded slices and returns a structured delta.
 *
 * Only FsNode-backed content is managed here. Pure Docmost pages (pages
 * created directly in Docmost, not from PDF ingestion) are not touched by
 * reingest — they are managed through the regular Docmost UI.
 */
@Injectable()
export class FileSystemDiffService {
  private readonly logger = new Logger(FileSystemDiffService.name);

  computeDelta(
    dbNodes: FsNode[],
    incoming: ScaffoldEntry[],
  ): DeltaResult {
    const dbById = new Map(dbNodes.map((n) => [n.id, n]));
    const dbByPath = new Map(dbNodes.map((n) => [n.path, n]));
    const dbByDocmostPageId = new Map(
      dbNodes
        .filter((n) => n.docmostPageId)
        .map((n) => [n.docmostPageId!, n]),
    );
    const incomingPagePaths = new Set(
      incoming
        .filter((entry) => entry.nodeType === NodeType.PAGE)
        .map((entry) => entry.path),
    );
    const seenDbIds = new Set<string>();

    const addFolders: ScaffoldEntry[] = [];
    const addPdfs: ScaffoldEntry[] = [];
    const updates: DeltaUpdate[] = [];
    const replacePdfs: Array<{ node: FsNode; entry: ScaffoldEntry }> = [];

    for (const entry of incoming) {
      if (entry.nodeType === NodeType.PAGE) {
        const existing =
          (entry.existingNodeId ? dbById.get(entry.existingNodeId) : undefined) ??
          (entry.existingDocmostPageId
            ? dbByDocmostPageId.get(entry.existingDocmostPageId)
            : undefined) ??
          dbByPath.get(entry.path);
        if (existing?.nodeType === NodeType.PAGE) {
          seenDbIds.add(existing.id);
          const upd = this.buildUpdate(existing, entry);
          if (upd) updates.push(upd);
        }
        continue;
      }

      if (entry.nodeType === NodeType.FOLDER) {
        // Native page exports use a virtual folder to hold the page's own .txt
        // stub plus child page stubs. That folder is not an FsNode.
        if (incomingPagePaths.has(entry.path) && dbByPath.get(entry.path)?.nodeType === NodeType.PAGE) {
          continue;
        }
        // Folder paths are structural ground truth. Some ZIPs list child files before
        // parent directory entries, so synthesized ancestors may not carry [##r].
        const existing = dbByPath.get(entry.path);
        if (existing?.nodeType === NodeType.FOLDER) {
          seenDbIds.add(existing.id);
          const upd = this.buildUpdate(existing, entry);
          if (upd) updates.push(upd);
        } else {
          addFolders.push(entry);
        }
        continue;
      }

      // PDF / PAGE_PDF

      if (entry.isRef && entry.existingNodeId) {
        // Came from a [##r]-tagged .txt stub — match by the recorded node ID
        const existing = dbById.get(entry.existingNodeId);
        if (existing) {
          seenDbIds.add(existing.id);
          const upd = this.buildUpdate(existing, entry);
          if (upd) updates.push(upd);
        } else {
          this.logger.warn(
            `[##r] stub references unknown fs_node_id=${entry.existingNodeId} — entry skipped`,
          );
        }
        continue;
      }

      // Non-ref: a brand-new .pdf dropped into the scaffold.
      // Same path as an existing node → REPLACE (re-ingest with new content);
      // otherwise ADD.
      const existingAtPath = dbByPath.get(entry.path);
      if (
        existingAtPath &&
        (existingAtPath.nodeType === NodeType.PDF ||
          existingAtPath.nodeType === NodeType.PAGE_PDF)
      ) {
        seenDbIds.add(existingAtPath.id);
        replacePdfs.push({ node: existingAtPath, entry });
      } else {
        addPdfs.push(entry);
      }
    }

    const removes = dbNodes.filter((n) => !seenDbIds.has(n.id));

    return { addFolders, addPdfs, removes, updates, replacePdfs };
  }

  private buildUpdate(existing: FsNode, entry: ScaffoldEntry): DeltaUpdate | null {
    const changes: DeltaUpdate = { nodeId: existing.id };
    let hasChanges = false;

    if (entry.name !== existing.name) {
      changes.name = entry.name;
      hasChanges = true;
    }
    if (entry.path !== existing.path) {
      changes.path = entry.path;
      hasChanges = true;
    }
    if ((entry.orderNumber ?? null) !== (existing.orderNumber ?? null)) {
      changes.orderNumber = entry.orderNumber;
      hasChanges = true;
    }

    return hasChanges ? changes : null;
  }
}
