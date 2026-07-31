import { Injectable, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { FsNode } from '@docmost/db/types/entity.types';
import { dbOrTx } from '@docmost/db/utils';
import { getPageTitle } from '../../../common/helpers/constants';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { NodeType } from '../types/file-system.types';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { FileSystemUploadSyncService } from './file-system-upload-sync.service';

type LinkedPage = {
  id: string;
  title: string | null;
  parentPageId: string | null;
  position: string;
  deletedAt: Date | string | null;
};

type NodeUpdate = {
  id: string;
  parentId: string | null;
  name: string;
  nodeType: NodeType;
  path: string;
  depth: number;
  position: number;
  orderNumber: number;
  deletedAt: Date | null;
};

@Injectable()
export class FileSystemPageSyncService {
  private readonly logger = new Logger(FileSystemPageSyncService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly uploadSyncService: FileSystemUploadSyncService,
  ) {}

  async syncPages(
    pageIds: string[],
    workspaceId?: string | null,
  ): Promise<void> {
    if (!workspaceId || pageIds.length === 0) return;

    const affectedTrees = await this.db
      .selectFrom('fsNodes')
      .select('treeId')
      .distinct()
      .where('docmostPageId', 'in', pageIds)
      .where('workspaceId', '=', workspaceId)
      .execute();

    for (const { treeId } of affectedTrees) {
      await this.syncTree(treeId, workspaceId);
      await this.uploadSyncService.refreshTreeMetadata(treeId, workspaceId);
    }
  }

  async syncTree(treeId: string, workspaceId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const nodes = await trx
        .selectFrom('fsNodes')
        .selectAll()
        .where('treeId', '=', treeId)
        .where('workspaceId', '=', workspaceId)
        .orderBy('depth', 'asc')
        .orderBy('position', 'asc')
        .execute();

      const pageIds = nodes
        .map((node) => node.docmostPageId)
        .filter((id): id is string => !!id);

      if (pageIds.length === 0) return;

      const pages = await trx
        .selectFrom('pages')
        .select(['id', 'title', 'parentPageId', 'position', 'deletedAt'])
        .where('id', 'in', pageIds)
        .where('workspaceId', '=', workspaceId)
        .execute();

      const updates = this.computeUpdates(nodes as FsNode[], pages as LinkedPage[]);
      const nodeById = new Map((nodes as FsNode[]).map((node) => [node.id, node]));

      // 1. Soft-delete first so freed paths leave the partial unique index
      //    (idx_fs_nodes_tree_path WHERE deleted_at IS NULL) before any
      //    surviving node tries to reclaim them.
      const deletions = updates.filter((update) => update.deletedAt);
      for (const update of deletions) {
        await this.updateNode(update, workspaceId, trx);
      }

      // 2. Park live path-changers in a temporary path to avoid swap collisions.
      const liveUpdates = updates.filter((update) => !update.deletedAt);
      const pathChangingLiveUpdates = liveUpdates.filter((update) => {
        const node = nodeById.get(update.id);
        return !!node && node.path !== update.path;
      });
      for (const update of pathChangingLiveUpdates) {
        await this.moveNodeToTemporaryPath(update, workspaceId, trx);
      }

      // 3. Apply the surviving updates.
      for (const update of liveUpdates) {
        await this.updateNode(update, workspaceId, trx);
      }
    });
  }

  async syncSiblingPositionsForNode(nodeId: string, workspaceId: string): Promise<void> {
    const node = await this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('id', '=', nodeId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (!node) return;

    const allNodes = await this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('treeId', '=', node.treeId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .execute();

    const parentPath = this.parentPathForNode(node as FsNode);
    const siblings = (allNodes as FsNode[]).filter((candidate) => {
      if (!candidate.docmostPageId) return false;
      if (this.parentPathForNode(candidate) !== parentPath) return false;
      return this.isVisibleSidebarNode(candidate, allNodes as FsNode[]);
    });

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
      await this.db
        .updateTable('pages')
        .set({ position, updatedAt: new Date() })
        .where('id', '=', sibling.docmostPageId!)
        .where('workspaceId', '=', workspaceId)
        .execute();
    }
  }

  private parentPathForNode(node: FsNode): string | null {
    const lastSlash = node.path.lastIndexOf('/');
    return lastSlash > -1 ? node.path.substring(0, lastSlash) : null;
  }

  private isVisibleSidebarNode(node: FsNode, allNodes: FsNode[]): boolean {
    if (node.nodeType !== NodeType.PAGE_PDF || !node.docmostPageId) return true;
    const parentPath = this.parentPathForNode(node);
    if (!parentPath) return true;
    const parent = allNodes.find(
      (candidate) =>
        candidate.nodeType === NodeType.FOLDER &&
        candidate.path === parentPath &&
        candidate.docmostPageId === node.docmostPageId,
    );
    return !parent;
  }

  private computeUpdates(nodes: FsNode[], pages: LinkedPage[]): NodeUpdate[] {
    const pageById = new Map(pages.map((page) => [page.id, page]));
    const nodeByPageId = new Map<string, FsNode>();
    const activeNodes: FsNode[] = [];
    const deletedPathPrefixes: string[] = [];

    for (const node of nodes) {
      if (!node.docmostPageId) continue;
      const existing = nodeByPageId.get(node.docmostPageId);
      if (!existing || this.preferPageOwner(node, existing)) {
        nodeByPageId.set(node.docmostPageId, node);
      }

      const page = pageById.get(node.docmostPageId);
      if (!page || page.deletedAt) {
        deletedPathPrefixes.push(node.path);
      } else if (page) {
        activeNodes.push(node);
      }
    }

    const shouldDelete = (node: FsNode) =>
      deletedPathPrefixes.some(
        (prefix) => node.path === prefix || node.path.startsWith(`${prefix}/`),
      );

    const structuralNodes = activeNodes.filter((node) =>
      node.docmostPageId ? nodeByPageId.get(node.docmostPageId)?.id === node.id : true,
    );
    const activeNodeIds = new Set(activeNodes.map((node) => node.id));
    const hasActiveDocmostChild = this.buildActiveDocmostChildSet(
      structuralNodes,
      pageById,
      nodeByPageId,
    );
    const pagePdfOwnerIds = this.buildPagePdfOwnerSet(activeNodes, nodeByPageId);
    const reservedSegmentsByParent = this.buildReservedSegmentsByParent(
      nodes,
      activeNodeIds,
      shouldDelete,
    );
    const siblingsByParentPageId = this.groupActiveSiblings(structuralNodes, pageById);
    const orderByNodeId = new Map<string, number>();
    for (const siblings of siblingsByParentPageId.values()) {
      siblings.forEach((node, index) => orderByNodeId.set(node.id, index));
    }

    const computed = new Map<string, NodeUpdate | null>();
    const computing = new Set<string>();
    const updates: NodeUpdate[] = [];

    const computeActiveNode = (node: FsNode): NodeUpdate | null => {
      if (computed.has(node.id)) return computed.get(node.id)!;
      if (computing.has(node.id)) {
        this.logger.warn(`[fs-page-sync] detected page parent cycle for fs_node=${node.id}`);
        computed.set(node.id, null);
        return null;
      }

      const page = node.docmostPageId ? pageById.get(node.docmostPageId) : undefined;
      if (!page || page.deletedAt || shouldDelete(node)) {
        computed.set(node.id, null);
        return null;
      }

      computing.add(node.id);

      let parentUpdate: NodeUpdate | null = null;
      let parentNode: FsNode | undefined;
      if (page.parentPageId) {
        parentNode = nodeByPageId.get(page.parentPageId);
        if (!parentNode) {
          this.logger.warn(
            `[fs-page-sync] skipping fs_node=${node.id}: parent page ${page.parentPageId} is not backed by an FsNode`,
          );
          computing.delete(node.id);
          computed.set(node.id, null);
          return null;
        }

        parentUpdate = computeActiveNode(parentNode);
        if (!parentUpdate) {
          computing.delete(node.id);
          computed.set(node.id, null);
          return null;
        }
      }

      const name = this.nodeNameFromPage(node, page);
      const nodeType = this.reconciledNodeType(node, {
        hasActiveChild: hasActiveDocmostChild.has(node.id),
        hasPagePdfContent: pagePdfOwnerIds.has(node.id),
      });
      const position = orderByNodeId.get(node.id) ?? node.position;
      const parentPath = parentUpdate?.path ?? '';
      const pathSegment = this.allocatePathSegment(
        reservedSegmentsByParent,
        parentPath,
        this.pathSegmentForNodeType(nodeType, name),
      );
      const path = parentUpdate ? `${parentUpdate.path}/${pathSegment}` : pathSegment;
      const update: NodeUpdate = {
        id: node.id,
        parentId: parentNode?.id ?? null,
        name,
        nodeType,
        path,
        depth: parentUpdate ? parentUpdate.depth + 1 : 0,
        position,
        orderNumber: position + 1,
        deletedAt: null,
      };

      computing.delete(node.id);
      computed.set(node.id, update);
      return update;
    };

    for (const node of structuralNodes) {
      const update = computeActiveNode(node);
      if (update && this.nodeNeedsUpdate(node, update)) {
        updates.push(update);
      }
    }

    for (const node of activeNodes) {
      if (!node.docmostPageId) continue;
      const ownerNode = nodeByPageId.get(node.docmostPageId);
      if (!ownerNode || ownerNode.id === node.id) continue;
      if (node.nodeType === NodeType.PAGE) {
        updates.push({
          id: node.id,
          parentId: node.parentId,
          name: node.name,
          nodeType: node.nodeType as NodeType,
          path: node.path,
          depth: node.depth,
          position: node.position,
          orderNumber: node.orderNumber ?? node.position + 1,
          deletedAt: new Date(),
        });
        continue;
      }

      const ownerUpdate = computeActiveNode(ownerNode);
      const page = pageById.get(node.docmostPageId);
      if (!ownerUpdate || !page) continue;

      const name = this.nodeNameFromPage(node, page);
      const nodeType = this.reconciledNodeType(node, {
        hasActiveChild: hasActiveDocmostChild.has(node.id),
        hasPagePdfContent: pagePdfOwnerIds.has(node.id),
      });
      const pathSegment = this.allocatePathSegment(
        reservedSegmentsByParent,
        ownerUpdate.path,
        this.pathSegmentForNodeType(nodeType, name),
      );
      const update: NodeUpdate = {
        id: node.id,
        parentId: ownerNode.id,
        name,
        nodeType,
        path: `${ownerUpdate.path}/${pathSegment}`,
        depth: ownerUpdate.depth + 1,
        position: node.position,
        orderNumber: node.orderNumber ?? node.position + 1,
        deletedAt: null,
      };

      if (this.nodeNeedsUpdate(node, update)) {
        updates.push(update);
      }
    }

    for (const node of nodes) {
      if (shouldDelete(node) && !node.deletedAt) {
        updates.push({
          id: node.id,
          parentId: node.parentId,
          name: node.name,
          nodeType: node.nodeType as NodeType,
          path: node.path,
          depth: node.depth,
          position: node.position,
          orderNumber: node.orderNumber ?? node.position + 1,
          deletedAt: new Date(),
        });
      }
    }

    return updates;
  }

  private buildActiveDocmostChildSet(
    structuralNodes: FsNode[],
    pageById: Map<string, LinkedPage>,
    nodeByPageId: Map<string, FsNode>,
  ): Set<string> {
    const hasChild = new Set<string>();
    for (const node of structuralNodes) {
      if (!node.docmostPageId) continue;
      const page = pageById.get(node.docmostPageId);
      if (!page?.parentPageId) continue;
      const parentNode = nodeByPageId.get(page.parentPageId);
      if (parentNode) hasChild.add(parentNode.id);
    }
    return hasChild;
  }

  private buildPagePdfOwnerSet(
    activeNodes: FsNode[],
    nodeByPageId: Map<string, FsNode>,
  ): Set<string> {
    const ownerIds = new Set<string>();
    for (const node of activeNodes) {
      if (node.nodeType !== NodeType.PAGE_PDF || !node.docmostPageId) continue;
      const owner = nodeByPageId.get(node.docmostPageId);
      if (owner) ownerIds.add(owner.id);
    }
    return ownerIds;
  }

  private reconciledNodeType(
    node: FsNode,
    opts: { hasActiveChild: boolean; hasPagePdfContent: boolean },
  ): NodeType {
    if (
      !node.docmostPageId ||
      (node.nodeType !== NodeType.FOLDER && node.nodeType !== NodeType.PAGE)
    ) {
      return node.nodeType as NodeType;
    }
    return opts.hasActiveChild || opts.hasPagePdfContent
      ? NodeType.FOLDER
      : NodeType.PAGE;
  }

  private buildReservedSegmentsByParent(
    nodes: FsNode[],
    activeNodeIds: Set<string>,
    shouldDelete: (node: FsNode) => boolean,
  ): Map<string, Set<string>> {
    const reserved = new Map<string, Set<string>>();

    for (const node of nodes) {
      if (node.deletedAt || activeNodeIds.has(node.id) || shouldDelete(node)) continue;
      const parentPath = this.parentPathForNode(node) ?? '';
      const segment = this.pathSegmentFromPath(node.path);
      this.reservePathSegment(reserved, parentPath, segment);
    }

    return reserved;
  }

  private allocatePathSegment(
    reservedSegmentsByParent: Map<string, Set<string>>,
    parentPath: string,
    baseSegment: string,
  ): string {
    const reserved = reservedSegmentsByParent.get(parentPath) ?? new Set<string>();
    reservedSegmentsByParent.set(parentPath, reserved);

    if (!reserved.has(baseSegment)) {
      reserved.add(baseSegment);
      return baseSegment;
    }

    const ext = baseSegment.toLowerCase().endsWith('.pdf') ? '.pdf' : '';
    const stem = ext ? baseSegment.slice(0, -ext.length) : baseSegment;
    let i = 2;
    let candidate = `${stem} (${i})${ext}`;
    while (reserved.has(candidate)) {
      i += 1;
      candidate = `${stem} (${i})${ext}`;
    }
    reserved.add(candidate);
    return candidate;
  }

  private reservePathSegment(
    reservedSegmentsByParent: Map<string, Set<string>>,
    parentPath: string,
    segment: string,
  ): void {
    const reserved = reservedSegmentsByParent.get(parentPath) ?? new Set<string>();
    reserved.add(segment);
    reservedSegmentsByParent.set(parentPath, reserved);
  }

  private pathSegmentFromPath(path: string): string {
    const slash = path.lastIndexOf('/');
    return slash === -1 ? path : path.slice(slash + 1);
  }

  private preferPageOwner(candidate: FsNode, existing: FsNode): boolean {
    if (candidate.nodeType === NodeType.FOLDER && existing.nodeType !== NodeType.FOLDER) {
      return true;
    }
    if (candidate.nodeType !== NodeType.FOLDER && existing.nodeType === NodeType.FOLDER) {
      return false;
    }
    if (candidate.depth !== existing.depth) return candidate.depth < existing.depth;
    return candidate.path.localeCompare(existing.path) < 0;
  }

  private groupActiveSiblings(
    nodes: FsNode[],
    pageById: Map<string, LinkedPage>,
  ): Map<string, FsNode[]> {
    const byParent = new Map<string, FsNode[]>();

    for (const node of nodes) {
      if (!node.docmostPageId) continue;
      const page = pageById.get(node.docmostPageId);
      if (!page || page.deletedAt) continue;

      const key = page.parentPageId ?? '__root__';
      const siblings = byParent.get(key) ?? [];
      siblings.push(node);
      byParent.set(key, siblings);
    }

    for (const siblings of byParent.values()) {
      siblings.sort((a, b) => {
        const pageA = a.docmostPageId ? pageById.get(a.docmostPageId) : undefined;
        const pageB = b.docmostPageId ? pageById.get(b.docmostPageId) : undefined;
        return (
          (pageA?.position ?? '').localeCompare(pageB?.position ?? '') ||
          a.id.localeCompare(b.id)
        );
      });
    }

    return byParent;
  }

  private nodeNameFromPage(node: FsNode, page: LinkedPage): string {
    const title = getPageTitle(page.title);
    return this.cleanName(title || node.name || 'Untitled');
  }

  private cleanName(name: string): string {
    const cleaned = name
      .replace(/[\/\\]/g, '-')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim();
    return cleaned || 'Untitled';
  }

  private pathSegmentForNode(node: FsNode, name: string): string {
    return this.pathSegmentForNodeType(node.nodeType as NodeType, name);
  }

  private pathSegmentForNodeType(nodeType: NodeType, name: string): string {
    if (nodeType === NodeType.FOLDER || nodeType === NodeType.PAGE) return name;
    if (nodeType === NodeType.PDF || nodeType === NodeType.PAGE_PDF) {
      return `${name}.pdf`;
    }
    return name;
  }

  private nodeNeedsUpdate(node: FsNode, update: NodeUpdate): boolean {
    return (
      node.parentId !== update.parentId ||
      node.name !== update.name ||
      node.nodeType !== update.nodeType ||
      node.path !== update.path ||
      node.depth !== update.depth ||
      node.position !== update.position ||
      (node.orderNumber ?? null) !== update.orderNumber ||
      node.deletedAt !== update.deletedAt
    );
  }

  private async updateNode(
    update: NodeUpdate,
    workspaceId: string,
    trx: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('fsNodes')
      .set({
        parentId: update.parentId,
        name: update.name,
        nodeType: update.nodeType,
        path: update.path,
        depth: update.depth,
        position: update.position,
        orderNumber: update.orderNumber,
        deletedAt: update.deletedAt,
        updatedAt: new Date(),
      })
      .where('id', '=', update.id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  private async moveNodeToTemporaryPath(
    update: NodeUpdate,
    workspaceId: string,
    trx: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('fsNodes')
      .set({
        path: `__fs_sync_tmp__/${Date.now()}-${update.id}`,
        updatedAt: new Date(),
      })
      .where('id', '=', update.id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }
}
