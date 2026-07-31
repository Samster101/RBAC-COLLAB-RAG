import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import { FsNode } from '@docmost/db/types/entity.types';
import { FsNodeRepo } from '../repos/fs-node.repo';

const POLL_JOB_ATTEMPTS = 240;
const POLL_JOB_DELAY_MS = 15 * 1000;
const RECOVERY_INTERVAL_MS = 5 * 60 * 1000;

@Injectable()
export class FileSystemUploadRecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FileSystemUploadRecoveryService.name);
  private recoveryTimer?: NodeJS.Timeout;

  constructor(
    @InjectQueue(QueueName.FILE_SYSTEM_QUEUE) private readonly fsQueue: Queue,
    private readonly fsNodeRepo: FsNodeRepo,
  ) {}

  onModuleInit(): void {
    void this.recoverProcessingUploads();
    this.recoveryTimer = setInterval(
      () => void this.recoverProcessingUploads(),
      RECOVERY_INTERVAL_MS,
    );
  }

  onModuleDestroy(): void {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
    }
  }

  async enqueuePollForNode(opts: {
    nodeId: string;
    workspaceId: string;
    documentId: string;
    jobId: string;
  }): Promise<void> {
    await this.fsQueue.add(
      QueueJob.FS_POLL_RAG_JOB,
      opts,
      {
        jobId: this.pollJobId(opts.nodeId),
        attempts: POLL_JOB_ATTEMPTS,
        backoff: { type: 'fixed', delay: POLL_JOB_DELAY_MS },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async recoverProcessingUploads(): Promise<void> {
    try {
      const nodes = await this.fsNodeRepo.findRecoverableProcessingUploads();
      await Promise.all(nodes.map((node) => this.enqueuePollForExistingNode(node)));
      if (nodes.length > 0) {
        this.logger.log(`[fs-upload-recovery] queued ${nodes.length} processing upload poll job(s)`);
      }
    } catch (err) {
      this.logger.warn(`[fs-upload-recovery] scan failed: ${err}`);
    }
  }

  private async enqueuePollForExistingNode(node: FsNode): Promise<void> {
    if (!node.ragDocumentId || !node.ragJobId) return;
    await this.enqueuePollForNode({
      nodeId: node.id,
      workspaceId: node.workspaceId,
      documentId: node.ragDocumentId,
      jobId: node.ragJobId,
    });
  }

  private pollJobId(nodeId: string): string {
    return `fs-poll-rag-${nodeId}`;
  }
}
