import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { EventName } from '../../common/events/event.contants';
import { PageSyncService } from './page-sync.service';

interface PageEvent {
  pageIds: string[];
  workspaceId?: string;
}

@Injectable()
export class PageSyncListener {
  constructor(private readonly pageSyncService: PageSyncService) {}

  // PAGE_UPDATED is not queued to AI_QUEUE by page.listener.ts, so we handle
  // it here directly. All other page events go through AiQueueProcessor.
  @OnEvent(EventName.PAGE_UPDATED)
  async onPageUpdated(event: PageEvent): Promise<void> {
    for (const pageId of event.pageIds) {
      await this.pageSyncService.syncPage(pageId, event.workspaceId);
    }
  }
}
