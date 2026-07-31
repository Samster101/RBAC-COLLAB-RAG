import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as JSZip from 'jszip';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { FsNodeRepo } from '../repos/fs-node.repo';
import { NodeType } from '../types/file-system.types';
import { applyRefTag } from '../utils/ref-tag.utils';
import { FsNode } from '@docmost/db/types/entity.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { FileSystemPageSyncService } from './file-system-page-sync.service';
import { FileSystemUploadSyncService } from './file-system-upload-sync.service';

export interface ExportResult {
  stream: NodeJS.ReadableStream;
  filename: string;
}

@Injectable()
export class FileSystemExportService {
  private readonly logger = new Logger(FileSystemExportService.name);

  constructor(
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly pageRepo: PageRepo,
    private readonly pageSyncService: FileSystemPageSyncService,
    private readonly uploadSyncService: FileSystemUploadSyncService,
  ) {}

  async exportTree(treeId: string, workspaceId: string): Promise<ExportResult> {
    const tree = await this.fsTreeRepo.findById(treeId, workspaceId);
    if (!tree) {
      throw new NotFoundException('File system tree not found');
    }

    await this.pageSyncService.syncTree(treeId, workspaceId);
    await this.uploadSyncService.refreshTreeMetadata(treeId, workspaceId);

    const refreshedTree = await this.fsTreeRepo.findById(treeId, workspaceId);

    const [fsNodes, pages] = await Promise.all([
      this.fsNodeRepo.findByTreeId(treeId, workspaceId),
      this.pageRepo.findAllBySpace(tree.spaceId, workspaceId),
    ]);

    const zip = new JSZip();
    const safeTreeName = tree.name.replace(/[^\w\s\-().]/g, '_').trim() || 'export';

    // The scaffoldVersion is maintained by reconcileScaffoldVersion() and only
    // changes when the FsNode structure changes.  Export simply reads and stamps
    // the current version so that re-exporting an unchanged tree produces the same
    // ID, letting users export → edit → re-upload without needing a fresh export
    // every time.  If the version is somehow null (very old tree that predates the
    // fingerprint system), seed it now.
    let version = refreshedTree?.scaffoldVersion;
    if (!version) {
      await this.fsTreeRepo.reconcileScaffoldVersion(treeId, workspaceId);
      const refreshed = await this.fsTreeRepo.findById(treeId, workspaceId);
      version = refreshed?.scaffoldVersion ?? randomUUID();
    }

    // Version stored as a root-level metadata file (no wrapper folder).
    zip.file('_scaffold_version', version);
    zip.file('contents.txt', this.buildContentsManifest(pages));
    this.buildFsNodeZip(zip, fsNodes, pages);

    const filename = `${safeTreeName}.zip`;

    const stream = zip.generateNodeStream({
      type: 'nodebuffer',
      streamFiles: true,
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });

    this.logger.log(
      `[fs-export] tree=${treeId} fsNodes=${fsNodes.length} v=${version} file="${filename}"`,
    );

    return { stream, filename };
  }

  private buildFsNodeZip(
    zip: JSZip,
    fsNodes: FsNode[],
    pages: Array<{ id: string; parentPageId: string | null; position: string }>,
  ): void {
    const sorted = [...fsNodes].sort((a, b) => a.depth - b.depth || a.position - b.position);
    const orderByPageId = this.buildOrderByPageId(pages);
    const fallbackOrderByPath = this.buildFallbackOrderByPath(sorted);
    const pathsWithChildren = new Set(
      sorted
        .map((node) =>
          node.path.includes('/') ? node.path.substring(0, node.path.lastIndexOf('/')) : null,
        )
        .filter((parentPath): parentPath is string => !!parentPath),
    );
    const zipFolderByFsPath = new Map<string, JSZip>();
    zipFolderByFsPath.set('', zip);

    for (const node of sorted) {
      const parentPath = node.path.includes('/')
        ? node.path.substring(0, node.path.lastIndexOf('/'))
        : '';
      const parentFolder = zipFolderByFsPath.get(parentPath) ?? zip;
      const orderNumber = this.exportOrderNumber(node, orderByPageId, fallbackOrderByPath);

      if (node.nodeType === NodeType.FOLDER) {
        const folderName = applyRefTag(node.name, orderNumber);
        const zipFolder = parentFolder.folder(folderName)!;
        zipFolderByFsPath.set(node.path, zipFolder);
        continue;
      }

      if (node.nodeType === NodeType.PAGE_PDF) {
        const taggedName = applyRefTag(node.name, orderNumber);
        parentFolder.file(`${taggedName}.txt`, this.buildFsNodeStub(node));
        continue;
      }

      if (node.nodeType === NodeType.PDF) {
        const taggedName = applyRefTag(node.name, orderNumber);
        parentFolder.file(`${taggedName}.txt`, this.buildFsNodeStub(node));
        continue;
      }

      if (node.nodeType === NodeType.PAGE) {
        const taggedName = applyRefTag(node.name, orderNumber);
        if (pathsWithChildren.has(node.path)) {
          const pageFolder = parentFolder.folder(taggedName)!;
          pageFolder.file(`${taggedName}.txt`, this.buildFsNodeStub(node));
          zipFolderByFsPath.set(node.path, pageFolder);
        } else {
          parentFolder.file(`${taggedName}.txt`, this.buildFsNodeStub(node));
        }
        continue;
      }
    }
  }

  private buildOrderByPageId(
    pages: Array<{ id: string; parentPageId: string | null; position: string }>,
  ): Map<string, number> {
    const byParent = new Map<string, Array<{ id: string; position: string }>>();
    for (const page of pages) {
      const key = page.parentPageId ?? '__root__';
      const siblings = byParent.get(key) ?? [];
      siblings.push({ id: page.id, position: page.position });
      byParent.set(key, siblings);
    }

    const orderByPageId = new Map<string, number>();
    for (const siblings of byParent.values()) {
      siblings.sort((a, b) => a.position.localeCompare(b.position) || a.id.localeCompare(b.id));
      siblings.forEach((page, index) => orderByPageId.set(page.id, index + 1));
    }
    return orderByPageId;
  }

  private buildFallbackOrderByPath(fsNodes: FsNode[]): Map<string, number> {
    const byParent = new Map<string, FsNode[]>();
    for (const node of fsNodes) {
      const key = node.path.includes('/')
        ? node.path.substring(0, node.path.lastIndexOf('/'))
        : '__root__';
      const siblings = byParent.get(key) ?? [];
      siblings.push(node);
      byParent.set(key, siblings);
    }

    const orderByPath = new Map<string, number>();
    for (const siblings of byParent.values()) {
      siblings
        .sort((a, b) => {
          if ((a.orderNumber ?? null) !== (b.orderNumber ?? null)) {
            if (a.orderNumber === null) return 1;
            if (b.orderNumber === null) return -1;
            return a.orderNumber - b.orderNumber;
          }
          return a.position - b.position || a.name.localeCompare(b.name);
        })
        .forEach((node, index) => orderByPath.set(node.path, index + 1));
    }
    return orderByPath;
  }

  private exportOrderNumber(
    node: FsNode,
    orderByPageId: Map<string, number>,
    fallbackOrderByPath: Map<string, number>,
  ): number | null {
    return (
      node.orderNumber ??
      (node.docmostPageId ? orderByPageId.get(node.docmostPageId) : undefined) ??
      fallbackOrderByPath.get(node.path) ??
      null
    );
  }

  private buildFsNodeStub(node: FsNode): string {
    const pending = 'pending';
    return (
      [
        `fs_node_id: ${node.id}`,
        `node_type: ${node.nodeType}`,
        `docmost_page_id: ${node.docmostPageId ?? pending}`,
        `rag_document_id: ${node.ragDocumentId ?? pending}`,
        `created_at: ${node.createdAt instanceof Date ? node.createdAt.toISOString() : node.createdAt}`,
      ].join('\n') + '\n'
    );
  }

  private buildContentsManifest(
    pages: Array<{
      id: string;
      title: string | null;
      parentPageId: string | null;
      position: string;
    }>,
  ): string {
    const pageIds = new Set(pages.map((page) => page.id));
    const childrenByParent = new Map<string | null, typeof pages>();

    for (const page of pages) {
      const parentId =
        page.parentPageId && pageIds.has(page.parentPageId)
          ? page.parentPageId
          : null;
      const children = childrenByParent.get(parentId) ?? [];
      children.push(page);
      childrenByParent.set(parentId, children);
    }

    const lines: string[] = [];
    const appendChildren = (parentId: string | null): void => {
      const children = childrenByParent.get(parentId) ?? [];
      children.sort(
        (a, b) => a.position.localeCompare(b.position) || a.id.localeCompare(b.id),
      );
      for (const page of children) {
        const title = page.title?.replace(/[\r\n]+/g, ' ').trim();
        if (title) lines.push(`${title} - ref: &%${title}%&`);
        appendChildren(page.id);
      }
    };

    appendChildren(null);
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
  }
}
