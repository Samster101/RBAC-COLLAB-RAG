import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { v7 as uuid7 } from 'uuid';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { FsNodeRepo } from '../repos/fs-node.repo';
import { FsDictRepo } from '../repos/fs-dict.repo';
import { FileSystemParserService } from './file-system-parser.service';
import { EnvironmentService } from '../../../integrations/environment/environment.service';
import { StorageService } from '../../../integrations/storage/storage.service';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { WsService } from '../../../ws/ws.service';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import {
  FsIngestPdfJobData,
  FsLimits,
  FsWatchdogJobData,
  IngestResult,
  NodeType,
  NodeStatus,
  TreeStatus,
  ParsedNode,
  FS_PDF_JOB_TIMEOUT_MS,
  FS_TREE_WATCHDOG_DELAY_MS,
} from '../types/file-system.types';
import { InsertableFsNode } from '@docmost/db/types/entity.types';
import { generateSlugId } from '../../../common/helpers';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';

@Injectable()
export class FileSystemService {
  private readonly logger = new Logger(FileSystemService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @InjectQueue(QueueName.FILE_SYSTEM_QUEUE) private readonly fsQueue: Queue,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly fsDictRepo: FsDictRepo,
    private readonly parserService: FileSystemParserService,
    private readonly environmentService: EnvironmentService,
    private readonly storageService: StorageService,
    private readonly pageRepo: PageRepo,
    private readonly wsService: WsService,
  ) {}

  get limits(): FsLimits {
    return {
      maxZipBytes: this.environmentService.getFsMaxZipMb() * 1024 * 1024,
      maxUncompressedBytes:
        this.environmentService.getFsMaxUncompressedMb() * 1024 * 1024,
      maxNodeCount: this.environmentService.getFsMaxNodeCount(),
      maxDepth: this.environmentService.getFsMaxDepth(),
    };
  }

  async ingest(opts: {
    zipBuffer: Buffer;
    name: string;
    spaceId: string;
    workspaceId: string;
    creatorId: string;
  }): Promise<IngestResult> {
    const { zipBuffer, name, spaceId, workspaceId, creatorId } = opts;

    // 0. Duplicate guard — reject re-upload of the same ZIP to the same space
    const contentHash = createHash('sha256').update(zipBuffer).digest('hex');
    const existing = await this.fsTreeRepo.findByContentHash(
      contentHash,
      spaceId,
      workspaceId,
    );
    if (existing && existing.status !== 'error') {
      throw new ConflictException(
        `This ZIP has already been ingested (tree=${existing.id}, status=${existing.status})`,
      );
    }

    // 1. Parse + validate zip in memory
    const { nodes, dict } = await this.parserService.parseZip(
      zipBuffer,
      this.limits,
    );

    // 2. Persist tree, nodes, dict in one transaction
    const treeId = uuid7();
    const insertableNodes = this.toInsertableNodes(nodes, treeId, spaceId, workspaceId, creatorId);

    await executeTx(this.db, async (trx) => {
      await this.fsTreeRepo.insert(
        {
          id: treeId,
          name,
          contentHash,
          status: TreeStatus.PROCESSING,
          nodeCount: nodes.length,
          spaceId,
          workspaceId,
          creatorId,
        },
        trx,
      );
      await this.fsNodeRepo.insertMany(insertableNodes, trx);
      await this.fsDictRepo.upsert(treeId, workspaceId, dict, trx);
    });

    // 3. Upload PDFs to storage and collect storage keys
    const pdfNodes = nodes.filter(
      (n) => n.nodeType === NodeType.PAGE_PDF || n.nodeType === NodeType.PDF,
    );
    const storageKeyMap = await this.uploadPdfsToStorage(
      pdfNodes,
      treeId,
      workspaceId,
    );

    // Update storage keys on nodes
    await this.updateStorageKeys(treeId, workspaceId, nodes, storageKeyMap);

    // 4. Create Docmost pages for all folder nodes (BFS depth order)
    const folderNodes = nodes
      .filter((n) => n.nodeType === NodeType.FOLDER)
      .sort((a, b) => a.depth - b.depth);

    const pageIdByPath: Record<string, string> = {};
    await this.createFolderPages(
      folderNodes,
      pageIdByPath,
      spaceId,
      workspaceId,
      creatorId,
      treeId,
    );

    // Update dict with real node IDs
    await this.refreshDictWithIds(treeId, workspaceId, dict);

    // 5. Enqueue one BullMQ job per PDF node
    const dbNodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    const nodeByPath = new Map(dbNodes.map((n) => [n.path, n]));

    const jobs: Array<{ name: string; data: FsIngestPdfJobData; opts?: Record<string, unknown> }> = [];

    for (const node of pdfNodes) {
      const dbNode = nodeByPath.get(node.path);
      if (!dbNode) continue;

      const parentFolderPageId = node.parentPath
        ? (pageIdByPath[node.parentPath] ?? null)
        : null;

      const nodeTitle =
        node.nodeType === NodeType.PAGE_PDF
          ? node.name
          : node.name;

      jobs.push({
        name: QueueJob.FS_INGEST_PDF,
        data: {
          nodeId: dbNode.id,
          treeId,
          workspaceId,
          spaceId,
          creatorId,
          storageKey: storageKeyMap[node.path],
          originalFilename: node.originalFilename!,
          nodeType: node.nodeType,
          parentFolderPageId,
          nodeTitle,
        },
        opts: { timeout: FS_PDF_JOB_TIMEOUT_MS },
      });
    }

    if (jobs.length > 0) {
      await this.fsQueue.addBulk(jobs);

      // Watchdog: if the tree isn't fully ingested within the deadline, roll back
      // all changes automatically and notify the creator.
      await this.fsQueue.add(
        QueueJob.FS_TREE_WATCHDOG,
        {
          treeId,
          workspaceId,
          spaceId,
          creatorId,
          treeName: name,
        } satisfies FsWatchdogJobData,
        {
          delay: FS_TREE_WATCHDOG_DELAY_MS,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } else {
      // No PDF nodes — all folders are already READY; settle the tree now
      // since the processor will never be called to do it.
      await this.fsTreeRepo.reconcileStatus(treeId, workspaceId);
      try {
        await this.wsService.emitToUsers([creatorId], {
          operation: 'fsIngestComplete',
          treeId,
          treeName: name,
          spaceId,
        });
      } catch (err) {
        this.logger.warn(`[fs-ingest] WS notification failed tree=${treeId}: ${err}`);
      }
    }

    // Set initial scaffold version
    await this.fsTreeRepo.update(treeId, workspaceId, { scaffoldVersion: randomUUID() });

    this.logger.log(
      `[fs-ingest] tree=${treeId} nodes=${nodes.length} pdfJobs=${jobs.length} workspace=${workspaceId}`,
    );

    return {
      treeId,
      status: TreeStatus.PROCESSING,
      nodeCount: nodes.length,
    };
  }

  private toInsertableNodes(
    nodes: ParsedNode[],
    treeId: string,
    spaceId: string,
    workspaceId: string,
    creatorId: string,
  ): InsertableFsNode[] {
    return nodes.map((node) => ({
      treeId,
      parentId: null,
      name: node.name,
      originalFilename: node.originalFilename,
      nodeType: node.nodeType,
      path: node.path,
      depth: node.depth,
      position: node.position,
      orderNumber: node.orderNumber,
      status: NodeStatus.PENDING,
      spaceId,
      workspaceId,
      creatorId,
    }));
  }

  private async uploadPdfsToStorage(
    pdfNodes: ParsedNode[],
    treeId: string,
    workspaceId: string,
  ): Promise<Record<string, string>> {
    const storageKeyMap: Record<string, string> = {};

    await Promise.all(
      pdfNodes.map(async (node) => {
        if (!node.fileBuffer) return;
        const storageKey = `fs-uploads/${workspaceId}/${treeId}/${node.path}`;
        await this.storageService.upload(storageKey, node.fileBuffer);
        storageKeyMap[node.path] = storageKey;
      }),
    );

    return storageKeyMap;
  }

  private async updateStorageKeys(
    treeId: string,
    workspaceId: string,
    nodes: ParsedNode[],
    storageKeyMap: Record<string, string>,
  ): Promise<void> {
    const dbNodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    const nodeByPath = new Map(dbNodes.map((n) => [n.path, n]));

    await Promise.all(
      nodes
        .filter((n) => storageKeyMap[n.path])
        .map(async (node) => {
          const dbNode = nodeByPath.get(node.path);
          if (!dbNode) return;
          await this.fsNodeRepo.update(dbNode.id, workspaceId, {
            storageKey: storageKeyMap[node.path],
          });
        }),
    );
  }

  private async createFolderPages(
    folderNodes: ParsedNode[],
    pageIdByPath: Record<string, string>,
    spaceId: string,
    workspaceId: string,
    creatorId: string,
    treeId: string,
  ): Promise<void> {
    const dbNodes = await this.fsNodeRepo.findFoldersByTreeId(treeId, workspaceId);
    const dbNodeByPath = new Map(dbNodes.map((n) => [n.path, n]));

    // Group siblings by parent path so we can assign fractional positions correctly
    const byParent = new Map<string, ParsedNode[]>();
    for (const folder of folderNodes) {
      const key = folder.parentPath ?? '__root__';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key)!.push(folder);
    }

    // Sort each sibling group: ordered nodes first (ascending), ties broken by name, nulls last
    for (const siblings of byParent.values()) {
      siblings.sort((a, b) => {
        if (a.orderNumber === null && b.orderNumber === null)
          return a.name.localeCompare(b.name);
        if (a.orderNumber === null) return 1;
        if (b.orderNumber === null) return -1;
        if (a.orderNumber !== b.orderNumber) return a.orderNumber - b.orderNumber;
        return a.name.localeCompare(b.name);
      });
    }

    // Walk depth-first (BFS already sorted by depth from caller) and create pages
    // Re-flatten in the sorted sibling order
    const sorted: ParsedNode[] = [];
    const visited = new Set<string>();
    const queue = [
      ...(byParent.get('__root__') ?? []).sort((a, b) => {
        if (a.orderNumber === null && b.orderNumber === null)
          return a.name.localeCompare(b.name);
        if (a.orderNumber === null) return 1;
        if (b.orderNumber === null) return -1;
        if (a.orderNumber !== b.orderNumber) return a.orderNumber - b.orderNumber;
        return a.name.localeCompare(b.name);
      }),
    ];

    while (queue.length > 0) {
      const node = queue.shift()!;
      if (visited.has(node.path)) continue;
      visited.add(node.path);
      sorted.push(node);
      const children = byParent.get(node.path) ?? [];
      queue.unshift(...children);
    }

    // Track the last fractional position assigned per parent
    const lastPositionByParent = new Map<string, string | null>();

    for (const folder of sorted) {
      const parentPageId = folder.parentPath
        ? (pageIdByPath[folder.parentPath] ?? null)
        : null;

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

      const dbNode = dbNodeByPath.get(folder.path);
      if (dbNode) {
        await this.fsNodeRepo.update(dbNode.id, workspaceId, {
          docmostPageId: page.id,
          status: NodeStatus.READY,
        });
      }
    }
  }

  private async refreshDictWithIds(
    treeId: string,
    workspaceId: string,
    dict: Record<string, unknown>,
  ): Promise<void> {
    const allNodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    const nodeByPath = new Map(allNodes.map((n) => [n.path, n]));

    const updateDict = (
      cursor: Record<string, unknown>,
      pathPrefix: string,
    ) => {
      for (const key of Object.keys(cursor)) {
        if (key.startsWith('__')) continue;
        const fullPath = pathPrefix ? `${pathPrefix}/${key}` : key;
        const entry = cursor[key] as Record<string, unknown>;
        const dbNode = nodeByPath.get(fullPath);
        if (dbNode) {
          entry.__id = dbNode.id;
        }
        updateDict(entry, fullPath);
      }
    };

    updateDict(dict, '');
    await this.fsDictRepo.upsert(treeId, workspaceId, dict);
  }

  async reconcileTreeStatus(treeId: string, workspaceId: string): Promise<void> {
    await this.fsTreeRepo.reconcileStatus(treeId, workspaceId);
  }
}
