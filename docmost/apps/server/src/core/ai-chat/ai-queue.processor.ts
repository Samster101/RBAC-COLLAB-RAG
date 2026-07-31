import { Logger, OnModuleDestroy } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { QueueJob, QueueName } from '../../integrations/queue/constants';
import { PageSyncService } from './page-sync.service';

@Processor(QueueName.AI_QUEUE)
export class AiQueueProcessor extends WorkerHost implements OnModuleDestroy {
  private readonly logger = new Logger(AiQueueProcessor.name);

  constructor(private readonly pageSyncService: PageSyncService) {
    super();
  }

  async process(job: Job): Promise<void> {
    const { pageIds, spaceId, workspaceId } = job.data as {
      pageIds?: string[];
      spaceId?: string;
      workspaceId?: string;
    };

    switch (job.name) {
      case QueueJob.PAGE_CREATED:
      case QueueJob.PAGE_CONTENT_UPDATED:
      case QueueJob.PAGE_RESTORED: {
        for (const pageId of pageIds ?? []) {
          await this.pageSyncService.syncPage(pageId, workspaceId);
        }
        break;
      }

      case QueueJob.PAGE_SOFT_DELETED:
      case QueueJob.PAGE_DELETED: {
        for (const pageId of pageIds ?? []) {
          await this.pageSyncService.deletePage(pageId, workspaceId);
        }
        break;
      }

      case QueueJob.SPACE_DELETED: {
        if (spaceId) {
          await this.pageSyncService.deleteSpace(spaceId, workspaceId);
        }
        break;
      }
    }
  }

  @OnWorkerEvent('active')
  onActive(job: Job) {
    this.logger.debug(`Processing AI queue job: ${job.name}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job) {
    this.logger.error(
      `Failed AI queue job: ${job.name}. Reason: ${job.failedReason}`,
    );
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job) {
    this.logger.debug(`Completed AI queue job: ${job.name}`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
    }
  }
}
