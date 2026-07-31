import { Injectable, Logger } from '@nestjs/common';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { FsNodeRepo } from '../repos/fs-node.repo';
import { FsDictRepo } from '../repos/fs-dict.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { WsService } from '../../../ws/ws.service';
import { StorageService } from '../../../integrations/storage/storage.service';

export type RollbackReason = 'timeout' | 'partial_failure';

@Injectable()
export class FileSystemRollbackService {
  private readonly logger = new Logger(FileSystemRollbackService.name);

  constructor(
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly fsDictRepo: FsDictRepo,
    private readonly pageRepo: PageRepo,
    private readonly wsService: WsService,
    private readonly storageService: StorageService,
  ) {}

  /**
   * Rolls back a tree upload by removing all associated DB rows and Docmost pages,
   * then notifying the creator via WebSocket.
   *
   * Uses an atomic CAS soft-delete to guarantee at-most-once execution even when
   * concurrent jobs (final-failure handler + watchdog) race to trigger rollback.
   *
   * Returns true if rollback ran, false if it was already claimed by another caller.
   */
  async rollbackTree(
    treeId: string,
    workspaceId: string,
    creatorId: string,
    treeName: string,
    spaceId: string,
    reason: RollbackReason,
  ): Promise<boolean> {
    // Atomically claim the rollback. If another process already soft-deleted the
    // tree, `softDeleteIfExists` returns false and we bail out immediately.
    const claimed = await this.fsTreeRepo.softDeleteIfExists(treeId, workspaceId);
    if (!claimed) {
      this.logger.warn(`[fs-rollback] tree=${treeId} already rolled back, skipping`);
      return false;
    }

    this.logger.warn(
      `[fs-rollback] starting | tree=${treeId} reason=${reason}`,
    );

    // Collect node → page mappings BEFORE soft-deleting nodes
    // (findByTreeId filters deletedAt IS NULL on fsNodes, which are still live)
    const nodes = await this.fsNodeRepo.findByTreeId(treeId, workspaceId);
    const pageIds = nodes
      .map((n) => n.docmostPageId)
      .filter((id): id is string => !!id);
    const storageKeys = [
      ...new Set(
        nodes.map((n) => n.storageKey).filter((key): key is string => !!key),
      ),
    ];
    const ingestErrors = nodes
      .map((node) => node.errorMessage)
      .filter((error): error is string => !!error);
    const sourceCleanupErrors: string[] = [];
    const deletedStorageKeys = new Set<string>();

    // Soft-delete all nodes in a single query
    await this.fsNodeRepo.softDeleteByTreeId(treeId, workspaceId);

    // Retain sources while retries are possible, then remove every remaining
    // object as part of terminal rollback.
    for (const storageKey of storageKeys) {
      try {
        await this.deleteSource(storageKey);
        deletedStorageKeys.add(storageKey);
      } catch (err) {
        sourceCleanupErrors.push(String(err));
        this.logger.error(
          `[fs-rollback] failed to delete source key="${storageKey}" tree=${treeId}: ${err}`,
        );
      }
    }
    await Promise.all(
      nodes
        .filter(
          (node) =>
            !!node.storageKey && deletedStorageKeys.has(node.storageKey),
        )
        .map((node) =>
          this.fsNodeRepo.update(node.id, workspaceId, { storageKey: null }),
        ),
    );

    // Remove Docmost pages one at a time; best-effort so a bad page doesn't block others
    for (const pageId of pageIds) {
      try {
        await this.pageRepo.removePage(pageId, creatorId, workspaceId);
      } catch (err) {
        this.logger.warn(
          `[fs-rollback] failed to remove page=${pageId} tree=${treeId}: ${err}`,
        );
      }
    }

    // Remove the navigation dictionary
    try {
      await this.fsDictRepo.deleteByTreeId(treeId, workspaceId);
    } catch (err) {
      this.logger.warn(`[fs-rollback] failed to delete dict for tree=${treeId}: ${err}`);
    }

    // Push failure notification to the uploader
    try {
      await this.wsService.emitToUsers([creatorId], {
        operation: 'fsIngestFailed',
        treeId,
        treeName,
        spaceId,
        reason,
        error: ingestErrors[0],
        sourceCleanupFailed: sourceCleanupErrors.length > 0,
      });
    } catch (err) {
      this.logger.warn(`[fs-rollback] WS notification failed tree=${treeId}: ${err}`);
    }

    this.logger.warn(
      `[fs-rollback] done | tree=${treeId} pages_removed=${pageIds.length} sources_removed=${storageKeys.length - sourceCleanupErrors.length}/${storageKeys.length} reason=${reason}`,
    );
    return true;
  }

  private async deleteSource(storageKey: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.storageService.delete(storageKey);
        return;
      } catch (err) {
        lastError = err;
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 2 ** (attempt - 1) * 1000));
        }
      }
    }
    throw lastError;
  }
}
