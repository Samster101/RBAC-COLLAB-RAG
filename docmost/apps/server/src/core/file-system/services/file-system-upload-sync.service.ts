import { Injectable, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { createHash, randomUUID } from 'crypto';
import { v7 as uuid7 } from 'uuid';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { FsNode, InsertableFsNode } from '@docmost/db/types/entity.types';
import { executeTx } from '@docmost/db/utils';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { FsNodeRepo } from '../repos/fs-node.repo';
import { FsDictRepo } from '../repos/fs-dict.repo';
import { NodeStatus, NodeType } from '../types/file-system.types';

const UPLOAD_TREE_NAME = 'Uploaded PDFs and Pages';

type PageRow = {
  id: string;
  title: string | null;
  parentPageId: string | null;
  position: string;
  creatorId: string | null;
  spaceId: string;
  workspaceId: string;
};

@Injectable()
export class FileSystemUploadSyncService {
  private readonly logger = new Logger(FileSystemUploadSyncService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly fsDictRepo: FsDictRepo,
  ) {}

  async ensureUploadTree(opts: {
    spaceId: string;
    workspaceId: string;
    creatorId: string;
  }): Promise<{ id: string }> {
    const existing = await this.fsTreeRepo.findBySpaceAndName(
      opts.spaceId,
      opts.workspaceId,
      UPLOAD_TREE_NAME,
    );
    if (existing) return existing;

    const tree = await this.fsTreeRepo.insert({
      id: uuid7(),
      name: UPLOAD_TREE_NAME,
      contentHash: null,
      scaffoldVersion: randomUUID(),
      status: 'ready',
      nodeCount: 0,
      spaceId: opts.spaceId,
      workspaceId: opts.workspaceId,
      creatorId: opts.creatorId,
    } as any);

    await this.fsDictRepo.upsert(tree.id, opts.workspaceId, {});
    return tree;
  }

  async createPdfUploadNode(opts: {
    filename: string;
    documentId?: string | null;
    spaceId: string;
    workspaceId: string;
    creatorId: string;
  }): Promise<FsNode> {
    const tree = await this.ensureUploadTree(opts);
    const existing = await this.fsNodeRepo.findByTreeId(tree.id, opts.workspaceId);
    const existingPaths = new Set(existing.map((node) => node.path));
    const title = this.cleanTitle(opts.filename.replace(/\.pdf$/i, '')) || 'Upload';
    const path = this.uniquePath(`${title}.pdf`, existingPaths);
    const position = this.nextPosition(existing, null);

    const [node] = await this.fsNodeRepo.insertMany([
      {
        treeId: tree.id,
        parentId: null,
        name: title,
        originalFilename: opts.filename,
        nodeType: NodeType.PDF,
        path,
        depth: 0,
        position,
        orderNumber: position + 1,
        status: NodeStatus.PROCESSING,
        ragDocumentId: opts.documentId ?? null,
        spaceId: opts.spaceId,
        workspaceId: opts.workspaceId,
        creatorId: opts.creatorId,
      } as InsertableFsNode,
    ]);

    await this.refreshTreeMetadata(tree.id, opts.workspaceId);
    return node;
  }

  async markNodeReady(opts: {
    nodeId: string;
    workspaceId: string;
    documentId?: string | null;
    jobId?: string | null;
    docmostPageId?: string | null;
  }): Promise<void> {
    const values: Record<string, unknown> = {
      status: NodeStatus.READY,
      errorMessage: null,
    };
    if (opts.documentId) values.ragDocumentId = opts.documentId;
    if (opts.jobId) values.ragJobId = opts.jobId;
    if (opts.docmostPageId) values.docmostPageId = opts.docmostPageId;

    const node = await this.fsNodeRepo.update(opts.nodeId, opts.workspaceId, values as any);
    if (node) {
      await this.refreshTreeMetadata(node.treeId, opts.workspaceId);
    }
  }

  async markNodeQueued(opts: {
    nodeId: string;
    workspaceId: string;
    documentId: string;
    jobId?: string | null;
  }): Promise<void> {
    const node = await this.fsNodeRepo.update(opts.nodeId, opts.workspaceId, {
      status: NodeStatus.PROCESSING,
      errorMessage: null,
      ragDocumentId: opts.documentId,
      ragJobId: opts.jobId ?? null,
    });
    if (node) {
      await this.refreshTreeMetadata(node.treeId, opts.workspaceId);
    }
  }

  async markNodeError(opts: {
    nodeId: string;
    workspaceId: string;
    errorMessage: string;
  }): Promise<void> {
    const node = await this.fsNodeRepo.update(opts.nodeId, opts.workspaceId, {
      status: NodeStatus.ERROR,
      errorMessage: opts.errorMessage,
    });
    if (node) {
      await this.refreshTreeMetadata(node.treeId, opts.workspaceId);
    }
  }

  async discardNode(opts: {
    nodeId: string;
    workspaceId: string;
  }): Promise<void> {
    const node = await this.fsNodeRepo.findById(opts.nodeId, opts.workspaceId);
    if (!node) return;

    await this.fsNodeRepo.softDeleteMany([node.id], opts.workspaceId);
    await this.refreshTreeMetadata(node.treeId, opts.workspaceId);
  }

  async syncSpacePages(opts: {
    spaceId: string;
    workspaceId: string;
    creatorId: string;
  }): Promise<void> {
    const existingTree = await this.fsTreeRepo.findBySpaceAndName(
      opts.spaceId,
      opts.workspaceId,
      UPLOAD_TREE_NAME,
    );
    if (existingTree) {
      await this.cleanupFailedUnlinkedPdfNodes(existingTree.id, opts.workspaceId);
      await this.cleanupDeletedLinkedNodes(existingTree.id, opts.workspaceId);
    }

    const pages = await this.db
      .selectFrom('pages')
      .select(['id', 'title', 'parentPageId', 'position', 'creatorId', 'spaceId', 'workspaceId'])
      .where('spaceId', '=', opts.spaceId)
      .where('workspaceId', '=', opts.workspaceId)
      .where('deletedAt', 'is', null)
      .orderBy('position', 'asc')
      .execute() as PageRow[];

    if (pages.length === 0) return;

    const linked = await this.fsNodeRepo.findByDocmostPageIds(
      pages.map((page) => page.id),
      opts.workspaceId,
    );
    const linkedPageIds = new Set(linked.map((node) => node.docmostPageId).filter(Boolean));
    const unlinkedPages = pages.filter((page) => !linkedPageIds.has(page.id));
    if (unlinkedPages.length === 0) return;

    const tree = existingTree ?? await this.ensureUploadTree(opts);
    const existing = await this.fsNodeRepo.findByTreeId(tree.id, opts.workspaceId);
    const existingPaths = new Set(existing.map((node) => node.path));
    const nodeByPageId = new Map(existing.map((node) => [node.docmostPageId, node]));
    const pageById = new Map(pages.map((page) => [page.id, page]));
    const pendingByPageId = new Map<string, InsertableFsNode>();

    const buildPath = (page: PageRow): { path: string; depth: number; parentPath: string | null } => {
      const title = this.cleanTitle(page.title || 'Untitled');
      if (!page.parentPageId) return { path: title, depth: 0, parentPath: null };
      const parent = pageById.get(page.parentPageId);
      if (!parent) return { path: title, depth: 0, parentPath: null };
      const parentBuilt = buildPath(parent);
      return {
        path: `${parentBuilt.path}/${title}`,
        depth: parentBuilt.depth + 1,
        parentPath: parentBuilt.path,
      };
    };

    const inserts: InsertableFsNode[] = [];
    for (const page of unlinkedPages) {
      const built = buildPath(page);
      const path = this.uniquePath(built.path, existingPaths);
      existingPaths.add(path);
      const siblings = pages.filter((candidate) => candidate.parentPageId === page.parentPageId);
      const orderNumber = siblings
        .sort((a, b) => a.position.localeCompare(b.position) || a.id.localeCompare(b.id))
        .findIndex((candidate) => candidate.id === page.id) + 1;

      const node = {
        treeId: tree.id,
        parentId: null,
        name: this.cleanTitle(page.title || 'Untitled'),
        originalFilename: null,
        nodeType: NodeType.PAGE,
        path,
        depth: built.depth,
        position: orderNumber - 1,
        orderNumber,
        status: NodeStatus.READY,
        docmostPageId: page.id,
        spaceId: opts.spaceId,
        workspaceId: opts.workspaceId,
        creatorId: page.creatorId ?? opts.creatorId,
      } as InsertableFsNode;
      inserts.push(node);
      pendingByPageId.set(page.id, node);
    }

    if (inserts.length === 0) return;

    await executeTx(this.db, async (trx) => {
      const inserted = await this.fsNodeRepo.insertMany(inserts, trx);
      for (const node of inserted) {
        nodeByPageId.set(node.docmostPageId, node);
      }
      for (const node of inserted) {
        const page = pageById.get(node.docmostPageId!);
        const parentNode = page?.parentPageId ? nodeByPageId.get(page.parentPageId) : null;
        if (parentNode) {
          await this.fsNodeRepo.update(node.id, opts.workspaceId, { parentId: parentNode.id }, trx);
        }
      }
    });

    this.logger.log(
      `[fs-upload-sync] materialized ${inserts.length} Docmost page node(s) tree=${tree.id}`,
    );
    await this.refreshTreeMetadata(tree.id, opts.workspaceId);
  }

  private async cleanupFailedUnlinkedPdfNodes(
    treeId: string,
    workspaceId: string,
  ): Promise<void> {
    const nodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    const staleNodeIds = nodes
      .filter((node) =>
        node.status === NodeStatus.ERROR &&
        !node.docmostPageId &&
        (node.nodeType === NodeType.PDF || node.nodeType === NodeType.PAGE_PDF),
      )
      .map((node) => node.id);

    if (staleNodeIds.length === 0) return;

    await this.fsNodeRepo.softDeleteMany(staleNodeIds, workspaceId);
    await this.refreshTreeMetadata(treeId, workspaceId);
  }

  private async cleanupDeletedLinkedNodes(
    treeId: string,
    workspaceId: string,
  ): Promise<void> {
    const nodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    const linkedPageIds = [...new Set(nodes.map((node) => node.docmostPageId).filter(Boolean))] as string[];
    if (linkedPageIds.length === 0) return;

    const pages = await this.db
      .selectFrom('pages')
      .select(['id', 'deletedAt'])
      .where('id', 'in', linkedPageIds)
      .where('workspaceId', '=', workspaceId)
      .execute() as Array<{ id: string; deletedAt: Date | string | null }>;

    const livePageIds = new Set(
      pages
        .filter((page) => !page.deletedAt)
        .map((page) => page.id),
    );
    const deletedOrMissingPageIds = new Set(
      linkedPageIds.filter((pageId) => !livePageIds.has(pageId)),
    );
    if (deletedOrMissingPageIds.size === 0) return;

    const deletedPathPrefixes = nodes
      .filter((node) => node.docmostPageId && deletedOrMissingPageIds.has(node.docmostPageId))
      .map((node) => node.path);

    const staleNodeIds = nodes
      .filter((node) =>
        deletedPathPrefixes.some(
          (prefix) => node.path === prefix || node.path.startsWith(`${prefix}/`),
        ),
      )
      .map((node) => node.id);

    if (staleNodeIds.length === 0) return;

    await this.fsNodeRepo.softDeleteMany(staleNodeIds, workspaceId);
    await this.refreshTreeMetadata(treeId, workspaceId);
  }

  async refreshTreeMetadata(treeId: string, workspaceId: string): Promise<void> {
    const nodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    await this.fsTreeRepo.update(treeId, workspaceId, {
      nodeCount: nodes.length,
      status: nodes.some((node) => node.status === NodeStatus.PROCESSING || node.status === NodeStatus.PENDING)
        ? 'processing'
        : nodes.some((node) => node.status === NodeStatus.ERROR)
          ? 'partial'
          : 'ready',
    } as any);
    await this.fsDictRepo.upsert(treeId, workspaceId, this.buildDict(nodes));
    await this.fsTreeRepo.reconcileScaffoldVersion(treeId, workspaceId);
  }

  private buildDict(nodes: FsNode[]): Record<string, unknown> {
    const root: Record<string, unknown> = {};
    for (const node of [...nodes].sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))) {
      const parts = node.path.replace(/\.pdf$/i, '').split('/').filter(Boolean);
      let cursor = root;
      for (const part of parts) {
        cursor[part] = (cursor[part] as Record<string, unknown>) ?? {};
        cursor = cursor[part] as Record<string, unknown>;
      }
      cursor.__id = node.id;
      cursor.__type = node.nodeType;
      if (node.docmostPageId) cursor.__pageId = node.docmostPageId;
      if (node.ragDocumentId) cursor.__documentId = node.ragDocumentId;
      if (node.ragJobId) cursor.__jobId = node.ragJobId;
    }
    root.__fingerprint = createHash('sha256')
      .update(nodes.map((node) => `${node.path}:${node.updatedAt}`).join('\n'))
      .digest('hex');
    return root;
  }

  private nextPosition(nodes: FsNode[], parentPath: string | null): number {
    const siblings = nodes.filter((node) => {
      const slash = node.path.lastIndexOf('/');
      const nodeParent = slash === -1 ? null : node.path.slice(0, slash);
      return nodeParent === parentPath;
    });
    return siblings.length;
  }

  private uniquePath(basePath: string, existingPaths: Set<string>): string {
    if (!existingPaths.has(basePath)) return basePath;
    const ext = basePath.toLowerCase().endsWith('.pdf') ? '.pdf' : '';
    const stem = ext ? basePath.slice(0, -ext.length) : basePath;
    let i = 2;
    while (existingPaths.has(`${stem} (${i})${ext}`)) i += 1;
    return `${stem} (${i})${ext}`;
  }

  private cleanTitle(raw: string): string {
    return raw
      .replace(/[/\\?%*:|"<>\0]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/\.(pdf|txt)$/i, '')
      .trim()
      .slice(0, 180) || 'Untitled';
  }
}
