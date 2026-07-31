import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { FsNode, InsertableFsNode } from '@docmost/db/types/entity.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { FsNodeRepo } from '../repos/fs-node.repo';
import { FsDictRepo } from '../repos/fs-dict.repo';
import { StorageService } from '../../../integrations/storage/storage.service';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import {
  DeltaUpdate,
  FsIngestPdfJobData,
  FS_PDF_JOB_TIMEOUT_MS,
  NodeStatus,
  NodeType,
  ReingestResult,
  ScaffoldEntry,
  TreeStatus,
} from '../types/file-system.types';
import { FileSystemScaffoldParserService } from './file-system-scaffold-parser.service';
import { FileSystemDiffService } from './file-system-diff.service';
import { generateSlugId } from '../../../common/helpers';

@Injectable()
export class FileSystemReingestService {
  private readonly logger = new Logger(FileSystemReingestService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @InjectQueue(QueueName.FILE_SYSTEM_QUEUE) private readonly fsQueue: Queue,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly fsDictRepo: FsDictRepo,
    private readonly storageService: StorageService,
    private readonly pageRepo: PageRepo,
    private readonly scaffoldParser: FileSystemScaffoldParserService,
    private readonly diffService: FileSystemDiffService,
  ) {}

  async reingest(opts: {
    treeId: string;
    workspaceId: string;
    spaceId: string;
    creatorId: string;
    zipBuffer: Buffer;
  }): Promise<ReingestResult> {
    const { treeId, workspaceId, spaceId, creatorId, zipBuffer } = opts;

    // 1. Load current tree state from DB
    const dbNodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);

    // 2. Parse scaffold ZIP
    const { entries: incoming, scaffoldVersion: incomingVersion } = await this.scaffoldParser.parse(zipBuffer);

    // Version gate: if tree has a scaffoldVersion, incoming must match
    const tree = await this.fsTreeRepo.findById(treeId, workspaceId);
    if (!tree) throw new ConflictException('Tree not found');
    // If the incoming scaffold carries a version it must exactly match the tree's
    // current version. Checking `incomingVersion` (not `tree.scaffoldVersion`) is
    // intentional: a scaffold without a version is the old format and we let it
    // through; a scaffold WITH a version that doesn't match means it came from a
    // different tree or is outdated.
    if (incomingVersion && tree.scaffoldVersion !== incomingVersion) {
      throw new ConflictException(
        `Scaffold version mismatch (scaffold v=${incomingVersion}, tree v=${tree.scaffoldVersion ?? 'none'}). ` +
        'Export a fresh scaffold from this tree before making changes.',
      );
    }

    // 3. Compute delta
    const { addFolders, addPdfs, removes, updates, replacePdfs } =
      this.diffService.computeDelta(dbNodes, incoming);

    // Determine which parent groups need position resyncing after delta is applied
    const dirtyParentPaths = this.computeDirtyParentPaths(addFolders, updates, dbNodes);

    this.logger.log(
      `[fs-reingest] tree=${treeId} +folders=${addFolders.length} +pdfs=${addPdfs.length} -nodes=${removes.length} ~updates=${updates.length} replace=${replacePdfs.length}`,
    );

    // Short-circuit if nothing changed
    if (
      !removes.length &&
      !updates.length &&
      !addFolders.length &&
      !addPdfs.length &&
      !replacePdfs.length
    ) {
      return {
        treeId,
        added: 0,
        removed: 0,
        updated: 0,
        replaced: 0,
        status: tree.status as TreeStatus,
        nodeCount: tree.nodeCount,
      };
    }

    // 4. Apply DB changes in one transaction
    let newFolderDbNodes: FsNode[] = [];
    let newPdfDbNodes: FsNode[] = [];

    await executeTx(this.db, async (trx) => {
      // Soft-delete removed nodes
      if (removes.length > 0) {
        await this.fsNodeRepo.softDeleteMany(
          removes.map((n) => n.id),
          workspaceId,
          trx,
        );
      }

      // Apply name / path / orderNumber updates (includes MOVE ops)
      for (const upd of updates) {
        await this.fsNodeRepo.update(
          upd.nodeId,
          workspaceId,
          this.updateableFields(upd),
          trx,
        );
      }

      // Insert new folder nodes
      if (addFolders.length > 0) {
        const insertable = this.toInsertable(
          addFolders,
          treeId,
          spaceId,
          workspaceId,
          creatorId,
          dbNodes,
        );
        newFolderDbNodes = await this.fsNodeRepo.insertMany(insertable, trx);
      }

      // Insert new PDF nodes
      if (addPdfs.length > 0) {
        const insertable = this.toInsertable(
          addPdfs,
          treeId,
          spaceId,
          workspaceId,
          creatorId,
          dbNodes,
        );
        newPdfDbNodes = await this.fsNodeRepo.insertMany(insertable, trx);
      }

      // Reset replacement nodes so the worker ingests the new bytes. Keeping the
      // old RAG id would trigger the processor's idempotency guard and discard
      // the replacement upload without indexing it.
      for (const { node } of replacePdfs) {
        await this.fsNodeRepo.update(
          node.id,
          workspaceId,
          {
            ragDocumentId: null,
            status: NodeStatus.PENDING,
            errorMessage: null,
          },
          trx,
        );
      }
    });

    // Propagate folder renames / moves to their Docmost pages (best-effort).
    // The fs_nodes transaction above updated name/path in the DB; here we mirror
    // those changes to the pages table so the Docmost sidebar reflects them.
    if (updates.length > 0) {
      const dbById = new Map(dbNodes.map((n) => [n.id, n]));
      // Build path→pageId from the pre-update snapshot — parent folders are
      // unchanged by definition (only their children are being moved/renamed).
      const pathToPageId: Record<string, string> = {};
      for (const n of dbNodes) {
        if (n.docmostPageId) pathToPageId[n.path] = n.docmostPageId;
      }
      for (const upd of updates) {
        const node = dbById.get(upd.nodeId);
        if (node?.docmostPageId && upd.path !== undefined) {
          pathToPageId[upd.path] = node.docmostPageId;
        }
      }
      await this.syncUpdatedNodePages(updates, dbById, pathToPageId, workspaceId);
    }

    // Soft-delete Docmost pages for removed FsNodes (outside transaction; best-effort)
    for (const node of removes) {
      if (node.docmostPageId) {
        try {
          await this.pageRepo.removePage(node.docmostPageId, creatorId, workspaceId);
        } catch (err) {
          this.logger.warn(
            `[fs-reingest] failed to remove page ${node.docmostPageId} for node ${node.id}: ${err}`,
          );
        }
      }
    }

    // Update tree node count outside the transaction (display-only counter)
    const countDelta = addFolders.length + addPdfs.length - removes.length;
    if (countDelta !== 0) {
      await this.fsTreeRepo.incrementNodeCount(treeId, workspaceId, countDelta);
    }

    // 5. Upload PDFs to storage (new + replace) in parallel
    const pdfEntriesToUpload = [
      ...addPdfs,
      ...replacePdfs.map((r) => r.entry),
    ];

    const storageKeyMap: Record<string, string> = {};
    await Promise.all(
      pdfEntriesToUpload.map(async (entry) => {
        if (!entry.fileBuffer) return;
        const storageKey = `fs-uploads/${workspaceId}/${treeId}/${entry.path}`;
        await this.storageService.upload(storageKey, entry.fileBuffer);
        storageKeyMap[entry.path] = storageKey;
      }),
    );

    // Persist storage keys for new PDF nodes
    const newPdfByPath = new Map(newPdfDbNodes.map((n) => [n.path, n]));
    await Promise.all([
      ...newPdfDbNodes.map(async (dbNode) => {
        const key = storageKeyMap[dbNode.path];
        if (key) await this.fsNodeRepo.update(dbNode.id, workspaceId, { storageKey: key });
      }),
      ...replacePdfs.map(async ({ node }) => {
        const key = storageKeyMap[node.path];
        if (key) await this.fsNodeRepo.update(node.id, workspaceId, { storageKey: key });
      }),
    ]);

    // 6. Build pageIdByPath from ALL existing (non-new) folder nodes
    const allDbFolders = await this.fsNodeRepo.findFoldersByTreeId(treeId, workspaceId);
    const newFolderIdSet = new Set(newFolderDbNodes.map((n) => n.id));
    const pageIdByPath: Record<string, string> = {};
    for (const n of allDbFolders) {
      if (!newFolderIdSet.has(n.id) && n.docmostPageId) {
        pageIdByPath[n.path] = n.docmostPageId;
      }
    }

    // 7. Create Docmost pages for new folder nodes (topological order)
    if (addFolders.length > 0) {
      const newFolderByPath = new Map(newFolderDbNodes.map((n) => [n.path, n]));
      await this.createNewFolderPages(
        addFolders,
        newFolderByPath,
        pageIdByPath,
        spaceId,
        workspaceId,
        creatorId,
      );
    }

    // 7b. Resync Docmost page positions for all dirty parent groups.
    // This re-sorts every sibling group (existing + new) by orderNumber so that
    // [n=N] tags are correctly reflected in the sidebar regardless of whether
    // the folder is new or pre-existing.
    if (dirtyParentPaths.size > 0) {
      await this.resyncNodePositions(dirtyParentPaths, treeId, workspaceId);
    }

    // 8. Patch dictionary in-place (skip if dict doesn't exist yet)
    await this.patchDictForChanges(
      treeId, workspaceId, removes, updates, dbNodes, newFolderDbNodes, newPdfDbNodes,
    );

    // 9. Enqueue BullMQ jobs for new + replaced PDFs
    const jobs: Array<{ name: string; data: FsIngestPdfJobData; opts?: Record<string, unknown> }> = [];

    for (const entry of addPdfs) {
      const dbNode = newPdfByPath.get(entry.path);
      if (!dbNode || !storageKeyMap[entry.path]) continue;
      jobs.push({
        name: QueueJob.FS_INGEST_PDF,
        data: {
          nodeId: dbNode.id,
          treeId,
          workspaceId,
          spaceId,
          creatorId,
          storageKey: storageKeyMap[entry.path],
          originalFilename: entry.originalFilename!,
          nodeType: entry.nodeType,
          parentFolderPageId: entry.parentPath ? (pageIdByPath[entry.parentPath] ?? null) : null,
          nodeTitle: entry.name,
        },
        opts: { timeout: FS_PDF_JOB_TIMEOUT_MS },
      });
    }

    for (const { node, entry } of replacePdfs) {
      if (!storageKeyMap[entry.path]) continue;
      jobs.push({
        name: QueueJob.FS_INGEST_PDF,
        data: {
          nodeId: node.id,
          treeId,
          workspaceId,
          spaceId,
          creatorId,
          storageKey: storageKeyMap[entry.path],
          originalFilename: entry.originalFilename!,
          nodeType: entry.nodeType,
          parentFolderPageId: entry.parentPath ? (pageIdByPath[entry.parentPath] ?? null) : null,
          nodeTitle: entry.name,
          updatePageId: node.docmostPageId ?? undefined,
          replaceDocumentId: node.ragDocumentId ?? undefined,
        },
        opts: { timeout: FS_PDF_JOB_TIMEOUT_MS },
      });
    }

    if (jobs.length > 0) {
      await this.fsQueue.addBulk(jobs);
    }

    // 10. Reconcile tree status and scaffold version, then return
    await this.fsTreeRepo.reconcileStatus(treeId, workspaceId);
    // reconcileScaffoldVersion fingerprints the current FsNodes and only rotates
    // the UUID when the structure actually changed (covers adds, removes, renames,
    // reorders — anything that alters the tree map).
    await this.fsTreeRepo.reconcileScaffoldVersion(treeId, workspaceId);
    const updatedTree = (await this.fsTreeRepo.findById(treeId, workspaceId))!;

    return {
      treeId,
      added: addFolders.length + addPdfs.length,
      removed: removes.length,
      updated: updates.length,
      replaced: replacePdfs.length,
      status: updatedTree.status as TreeStatus,
      nodeCount: updatedTree.nodeCount,
    };
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async createNewFolderPages(
    newFolders: ScaffoldEntry[],
    newFolderByPath: Map<string, FsNode>,
    pageIdByPath: Record<string, string>,
    spaceId: string,
    workspaceId: string,
    creatorId: string,
  ): Promise<void> {
    // Sort BFS (depth asc, then by orderNumber / name) so parents are created first
    const sorted = [...newFolders].sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      if (a.orderNumber !== null && b.orderNumber !== null) {
        return a.orderNumber !== b.orderNumber
          ? a.orderNumber - b.orderNumber
          : a.name.localeCompare(b.name);
      }
      if (a.orderNumber === null && b.orderNumber === null) return a.name.localeCompare(b.name);
      return a.orderNumber === null ? 1 : -1;
    });

    // Fractional position tracking per parent (new folders append after existing ones)
    const lastPositionByParent = new Map<string, string | null>();

    for (const folder of sorted) {
      const parentPageId = folder.parentPath ? (pageIdByPath[folder.parentPath] ?? null) : null;
      const parentKey = folder.parentPath ?? '__root__';
      const prevPosition = lastPositionByParent.get(parentKey) ?? null;
      const position = generateJitteredKeyBetween(prevPosition, null);
      lastPositionByParent.set(parentKey, position);

      const page = await this.pageRepo.insertPage({
        slugId: generateSlugId(),
        title: folder.name,
        spaceId,
        workspaceId,
        creatorId,
        lastUpdatedById: creatorId,
        parentPageId,
        position,
      });

      pageIdByPath[folder.path] = page.id;

      const dbNode = newFolderByPath.get(folder.path);
      if (dbNode) {
        await this.fsNodeRepo.update(dbNode.id, workspaceId, {
          docmostPageId: page.id,
          status: NodeStatus.READY,
        });
      }
    }
  }

  /**
   * Returns the set of parent paths whose children need position resyncing.
   * Covers: parents of newly added folders, and both old+new parents of any
   * node (folder or PDF) that was moved or had its orderNumber changed.
   */
  private computeDirtyParentPaths(
    addFolders: ScaffoldEntry[],
    updates: DeltaUpdate[],
    dbNodes: FsNode[],
  ): Set<string | null> {
    const dirty = new Set<string | null>();
    const dbById = new Map(dbNodes.map((n) => [n.id, n]));

    for (const entry of addFolders) {
      dirty.add(entry.parentPath);
    }

    for (const upd of updates) {
      const node = dbById.get(upd.nodeId);
      if (!node) continue;

      // Old parent is dirty whenever any node is moved or reordered
      const lastSlash = node.path.lastIndexOf('/');
      dirty.add(lastSlash > -1 ? node.path.substring(0, lastSlash) : null);

      // New parent is dirty if the node was moved to a different location
      if (upd.path !== undefined) {
        const newLastSlash = upd.path.lastIndexOf('/');
        dirty.add(newLastSlash > -1 ? upd.path.substring(0, newLastSlash) : null);
      }
    }

    return dirty;
  }

  /**
   * For each dirty parent, sorts ALL children that have a linked Docmost page
   * (folders and PDFs together) by orderNumber, then regenerates their fractional
   * positions so the Docmost sidebar reflects the scaffold ordering exactly.
   */
  private async resyncNodePositions(
    dirtyParentPaths: Set<string | null>,
    treeId: string,
    workspaceId: string,
  ): Promise<void> {
    const allNodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);

    for (const parentPath of dirtyParentPaths) {
      const siblings = allNodes.filter((n) => {
        if (!n.docmostPageId) return false;
        const lastSlash = n.path.lastIndexOf('/');
        const parent = lastSlash > -1 ? n.path.substring(0, lastSlash) : null;
        return parent === parentPath && this.isVisibleSidebarNode(n, allNodes);
      });

      if (siblings.length === 0) continue;

      siblings.sort((a, b) => {
        if (a.orderNumber === null && b.orderNumber === null) return a.name.localeCompare(b.name);
        if (a.orderNumber === null) return 1;
        if (b.orderNumber === null) return -1;
        if (a.orderNumber !== b.orderNumber) return a.orderNumber - b.orderNumber;
        return a.name.localeCompare(b.name);
      });

      let prevPosition: string | null = null;
      for (const sibling of siblings) {
        const position = generateJitteredKeyBetween(prevPosition, null);
        prevPosition = position;
        await this.pageRepo.updatePage({ position, workspaceId }, sibling.docmostPageId!);
      }
    }
  }

  private isVisibleSidebarNode(node: FsNode, allNodes: FsNode[]): boolean {
    if (node.nodeType !== NodeType.PAGE_PDF || !node.docmostPageId) return true;
    const lastSlash = node.path.lastIndexOf('/');
    if (lastSlash === -1) return true;
    const parentPath = node.path.substring(0, lastSlash);
    return !allNodes.some(
      (candidate) =>
        candidate.nodeType === NodeType.FOLDER &&
        candidate.path === parentPath &&
        candidate.docmostPageId === node.docmostPageId,
    );
  }

  private toInsertable(
    entries: ScaffoldEntry[],
    treeId: string,
    spaceId: string,
    workspaceId: string,
    creatorId: string,
    existingDbNodes: FsNode[],
  ): InsertableFsNode[] {
    // Compute base positions from existing sibling counts
    const existingCountByParent = new Map<string, number>();
    for (const n of existingDbNodes) {
      const lastSlash = n.path.lastIndexOf('/');
      const key = lastSlash > -1 ? n.path.substring(0, lastSlash) : '__root__';
      existingCountByParent.set(key, (existingCountByParent.get(key) ?? 0) + 1);
    }

    const newIndexByParent = new Map<string, number>();

    return entries.map((entry) => {
      const parentKey = entry.parentPath ?? '__root__';
      const idx = newIndexByParent.get(parentKey) ?? 0;
      newIndexByParent.set(parentKey, idx + 1);

      return {
        treeId,
        parentId: null,
        name: entry.name,
        originalFilename: entry.originalFilename,
        nodeType: entry.nodeType,
        path: entry.path,
        depth: entry.depth,
        position: (existingCountByParent.get(parentKey) ?? 0) + idx,
        orderNumber: entry.orderNumber,
        status: NodeStatus.PENDING,
        spaceId,
        workspaceId,
        creatorId,
      };
    });
  }

  /**
   * For each DeltaUpdate that touches any node with a linked Docmost page,
   * mirror the change: rename → update title, move → update parentPageId.
   * Handles FOLDER, PDF, and PAGE_PDF nodes.
   */
  private async syncUpdatedNodePages(
    updates: DeltaUpdate[],
    dbById: Map<string, FsNode>,
    pathToPageId: Record<string, string>,
    workspaceId: string,
  ): Promise<void> {
    for (const upd of updates) {
      const node = dbById.get(upd.nodeId);
      if (!node || !node.docmostPageId) continue;

      const pageFields: Record<string, unknown> = { workspaceId };
      if (upd.name !== undefined) {
        pageFields.title = upd.name;
      }
      if (upd.path !== undefined) {
        const lastSlash = upd.path.lastIndexOf('/');
        const newParentPath = lastSlash > -1 ? upd.path.substring(0, lastSlash) : null;
        if (newParentPath) {
          const newParentPageId = pathToPageId[newParentPath];
          if (!newParentPageId) {
            this.logger.warn(
              `[fs-reingest] skipping page parent sync for node ${node.id}: parent path "${newParentPath}" has no page id`,
            );
            continue;
          }
          pageFields.parentPageId = newParentPageId;
        } else {
          pageFields.parentPageId = null;
        }
      }

      if (Object.keys(pageFields).length <= 1) continue;

      try {
        await this.pageRepo.updatePage(pageFields as any, node.docmostPageId);
      } catch (err) {
        this.logger.warn(
          `[fs-reingest] failed to sync page ${node.docmostPageId} for node ${node.id}: ${err}`,
        );
      }
    }
  }

  private updateableFields(upd: DeltaUpdate): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (upd.name !== undefined) fields.name = upd.name;
    if (upd.path !== undefined) fields.path = upd.path;
    if (upd.orderNumber !== undefined) fields.orderNumber = upd.orderNumber;
    return fields;
  }

  /**
   * Patch the existing dict in-place for the changes from a reingest delta.
   * If no dict exists yet (shouldn't normally happen), skip entirely.
   */
  private async patchDictForChanges(
    treeId: string,
    workspaceId: string,
    removes: FsNode[],
    updates: DeltaUpdate[],
    dbNodes: FsNode[],
    newFolderDbNodes: FsNode[],
    newPdfDbNodes: FsNode[],
  ): Promise<void> {
    const existing = await this.fsDictRepo.findByTreeId(treeId, workspaceId);
    if (!existing) return;

    const raw = existing.dict;
    const dict = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
    const dbById = new Map(dbNodes.map((n) => [n.id, n]));

    // 1. Path-change updates (PDF moves): relocate entry and update __order
    for (const upd of updates) {
      if (upd.path === undefined) continue;
      const node = dbById.get(upd.nodeId);
      if (!node) continue;
      const oldEntry = this.dictGet(dict, node.path);
      const entry: Record<string, unknown> = oldEntry
        ? { ...oldEntry }
        : { __id: node.id, __type: node.nodeType };
      if (upd.orderNumber !== undefined) {
        if (upd.orderNumber !== null) entry.__order = upd.orderNumber;
        else delete entry.__order;
      }
      this.dictDelete(dict, node.path);
      this.dictSet(dict, upd.path, entry);
    }

    // 2. Remove deleted nodes
    for (const node of removes) {
      this.dictDelete(dict, node.path);
    }

    // 3. OrderNumber-only updates: patch __order in-place (no path change)
    for (const upd of updates) {
      if (upd.path !== undefined || upd.orderNumber === undefined) continue;
      const node = dbById.get(upd.nodeId);
      if (!node) continue;
      const entry = this.dictGet(dict, node.path);
      if (!entry) continue;
      if (upd.orderNumber !== null) entry.__order = upd.orderNumber;
      else delete entry.__order;
    }

    // 4. Insert new folder and PDF nodes
    for (const node of [...newFolderDbNodes, ...newPdfDbNodes]) {
      const entry: Record<string, unknown> = { __id: node.id, __type: node.nodeType };
      if (node.orderNumber !== null) entry.__order = node.orderNumber;
      this.dictSet(dict, node.path, entry);
    }

    await this.fsDictRepo.upsert(treeId, workspaceId, dict);
  }

  private dictGet(dict: Record<string, unknown>, path: string): Record<string, unknown> | undefined {
    const segs = path.split('/').filter(Boolean);
    let cursor = dict;
    for (const seg of segs) {
      if (typeof cursor[seg] !== 'object' || cursor[seg] === null) return undefined;
      cursor = cursor[seg] as Record<string, unknown>;
    }
    return cursor;
  }

  private dictSet(dict: Record<string, unknown>, path: string, value: Record<string, unknown>): void {
    const segs = path.split('/').filter(Boolean);
    let cursor = dict;
    for (let i = 0; i < segs.length - 1; i++) {
      if (typeof cursor[segs[i]] !== 'object' || cursor[segs[i]] === null) {
        cursor[segs[i]] = {};
      }
      cursor = cursor[segs[i]] as Record<string, unknown>;
    }
    cursor[segs[segs.length - 1]] = value;
  }

  private dictDelete(dict: Record<string, unknown>, path: string): void {
    const segs = path.split('/').filter(Boolean);
    let cursor = dict;
    for (let i = 0; i < segs.length - 1; i++) {
      if (typeof cursor[segs[i]] !== 'object' || cursor[segs[i]] === null) return;
      cursor = cursor[segs[i]] as Record<string, unknown>;
    }
    delete cursor[segs[segs.length - 1]];
  }
}
