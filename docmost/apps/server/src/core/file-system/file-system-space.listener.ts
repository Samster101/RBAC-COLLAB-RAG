import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { FsTreeRepo } from './repos/fs-tree.repo';
import { EventName } from '../../common/events/event.contants';
import { FileSystemPageSyncService } from './services/file-system-page-sync.service';

interface PageEvent {
  pageIds: string[];
  workspaceId: string;
}

/**
 * Listens for page-level changes and reconciles the scaffold version for any
 * FsTree whose folder nodes are backed by the affected pages.
 *
 * Pure Docmost pages (not linked to any FsNode) are ignored — the scaffold
 * only manages FsNode-backed content.
 */
@Injectable()
export class FileSystemSpaceListener {
  private readonly logger = new Logger(FileSystemSpaceListener.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly pageSyncService: FileSystemPageSyncService,
  ) {}

  @OnEvent(EventName.PAGE_CREATED)
  async handlePageCreated(event: PageEvent): Promise<void> {
    await this.reconcileForPages(event.pageIds, event.workspaceId);
  }

  @OnEvent(EventName.PAGE_UPDATED)
  async handlePageUpdated(event: PageEvent): Promise<void> {
    await this.pageSyncService.syncPages(event.pageIds, event.workspaceId);
    await this.reconcileForPages(event.pageIds, event.workspaceId);
  }

  @OnEvent(EventName.PAGE_SOFT_DELETED)
  async handlePageSoftDeleted(event: PageEvent): Promise<void> {
    await this.pageSyncService.syncPages(event.pageIds, event.workspaceId);
    await this.reconcileForPages(event.pageIds, event.workspaceId);
  }

  @OnEvent(EventName.PAGE_DELETED)
  async handlePageDeleted(event: PageEvent): Promise<void> {
    await this.pageSyncService.syncPages(event.pageIds, event.workspaceId);
  }

  @OnEvent(EventName.PAGE_RESTORED)
  async handlePageRestored(event: PageEvent): Promise<void> {
    await this.pageSyncService.syncPages(event.pageIds, event.workspaceId);
    await this.reconcileForPages(event.pageIds, event.workspaceId);
  }

  @OnEvent(EventName.PAGE_MOVED_TO_SPACE)
  async handlePageMovedToSpace(event: PageEvent): Promise<void> {
    await this.pageSyncService.syncPages(event.pageIds, event.workspaceId);
    await this.reconcileForPages(event.pageIds, event.workspaceId);
  }

  /**
   * Finds which FsTrees have folder nodes backed by any of the given page IDs
   * and calls reconcileScaffoldVersion on each.  Trees with no FsNode link to
   * these pages are untouched.
   */
  private async reconcileForPages(pageIds: string[], workspaceId: string): Promise<void> {
    if (pageIds.length === 0) return;
    try {
      const rows = await this.db
        .selectFrom('fsNodes')
        .select('treeId')
        .distinct()
        .where('docmostPageId', 'in', pageIds)
        .where('workspaceId', '=', workspaceId)
        .where('deletedAt', 'is', null)
        .execute();

      for (const { treeId } of rows) {
        await this.fsTreeRepo.reconcileScaffoldVersion(treeId, workspaceId);
      }
    } catch (err) {
      this.logger.warn(`[fs-space-listener] failed to reconcile scaffold version: ${err}`);
    }
  }
}
