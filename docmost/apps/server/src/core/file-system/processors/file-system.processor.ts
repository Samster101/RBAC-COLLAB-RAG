import { Logger, OnModuleDestroy } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import {
  FsIngestPdfJobData,
  FsPollRagJobData,
  FsWatchdogJobData,
  NodeStatus,
  TreeStatus,
} from '../types/file-system.types';
import { FsNodeRepo } from '../repos/fs-node.repo';
import { FsTreeRepo } from '../repos/fs-tree.repo';
import { FileSystemService } from '../services/file-system.service';
import { FileSystemRollbackService } from '../services/file-system-rollback.service';
import { StorageService } from '../../../integrations/storage/storage.service';
import { EnvironmentService } from '../../../integrations/environment/environment.service';
import { WsService } from '../../../ws/ws.service';
import { FileSystemUploadSyncService } from '../services/file-system-upload-sync.service';

const RAG_FORWARD_TIMEOUT_MS = 10 * 60 * 1000;
const SOURCE_DELETE_ATTEMPTS = 3;

interface RagIngestError {
  message: string;
  retryable: boolean;
}

@Processor(QueueName.FILE_SYSTEM_QUEUE, {
  // Allow multiple PDF jobs to run in parallel — without this the worker processes
  // one at a time, so a slow RAG call blocks every other pending node indefinitely.
  concurrency: 5,
  // RAG calls can take up to 10 min; give the lock enough headroom so BullMQ
  // doesn't consider the job stalled and fire a spurious retry while it's still running.
  lockDuration: 15 * 60 * 1000,
})
export class FileSystemProcessor extends WorkerHost implements OnModuleDestroy {
  private readonly logger = new Logger(FileSystemProcessor.name);

  constructor(
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsService: FileSystemService,
    private readonly rollbackService: FileSystemRollbackService,
    private readonly storageService: StorageService,
    private readonly environmentService: EnvironmentService,
    private readonly wsService: WsService,
    private readonly uploadSyncService: FileSystemUploadSyncService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === QueueJob.FS_INGEST_PDF) {
      return this.processPdf(job as Job<FsIngestPdfJobData>);
    }
    if (job.name === QueueJob.FS_TREE_WATCHDOG) {
      return this.processWatchdog(job as Job<FsWatchdogJobData>);
    }
    if (job.name === QueueJob.FS_POLL_RAG_JOB) {
      return this.processRagPoll(job as Job<FsPollRagJobData>);
    }
  }

  // ---------------------------------------------------------------------------
  // PDF ingest job
  // ---------------------------------------------------------------------------

  private async processPdf(job: Job<FsIngestPdfJobData>): Promise<void> {
    const {
      nodeId,
      treeId,
      workspaceId,
      spaceId,
      creatorId,
      storageKey,
      originalFilename,
      nodeType,
      parentFolderPageId,
      nodeTitle,
      updatePageId,
      replaceDocumentId,
    } = job.data;

    // Idempotency guard: if a previous attempt already ingested this node,
    // mark it ready and skip re-ingestion to avoid duplicate RAG documents.
    const existing = await this.fsNodeRepo.findById(nodeId, workspaceId);
    if (existing?.ragDocumentId) {
      this.logger.log(
        `[fs-processor] node=${nodeId} already ingested (ragDoc=${existing.ragDocumentId}), skipping`,
      );
      try {
        if (existing.storageKey) {
          await this.deleteSource(existing.storageKey, nodeId);
          await this.fsNodeRepo.update(nodeId, workspaceId, { storageKey: null });
        }
      } catch (err) {
        await this.fsNodeRepo.updateStatus(
          nodeId,
          workspaceId,
          NodeStatus.PENDING,
          `Source cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
      await this.fsNodeRepo.updateStatus(nodeId, workspaceId, NodeStatus.READY);
      await this.afterNodeSettled(treeId, workspaceId, spaceId, creatorId);
      return;
    }

    // Guard: storageKey must be set before we can read the PDF
    if (!storageKey) {
      await this.fsNodeRepo.updateStatus(
        nodeId,
        workspaceId,
        NodeStatus.ERROR,
        'Missing storageKey — PDF was never uploaded to storage',
      );
      await this.afterNodeSettled(treeId, workspaceId, spaceId, creatorId);
      return;
    }

    await this.fsNodeRepo.updateStatus(nodeId, workspaceId, NodeStatus.PROCESSING);

    let pdfBuffer: Buffer;
    try {
      pdfBuffer = await this.storageService.read(storageKey);
    } catch (err) {
      this.logger.error(`[fs-processor] failed to read storage key="${storageKey}": ${err}`);
      await this.fsNodeRepo.updateStatus(
        nodeId,
        workspaceId,
        NodeStatus.PENDING,
        `Storage read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }

    const ragBaseUrl = this.environmentService.getRagServiceUrl().replace(/\/$/, '');
    const ragToken = this.environmentService.getRagInternalToken();
    const ragHeaders: Record<string, string> = ragToken
      ? { 'x-internal-rag-token': ragToken }
      : {};

    const form = new FormData();
    const blob = new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' });
    form.append('file', blob, originalFilename);
    form.append('workspace_id', workspaceId);
    form.append('space_id', spaceId);
    form.append('title', nodeTitle);
    form.append('created_by', creatorId);
    form.append('build_page', 'true');
    form.append('node_type', nodeType);
    form.append('fs_node_id', nodeId);
    if (parentFolderPageId) {
      form.append('parent_page_id', parentFolderPageId);
    }
    if (updatePageId) {
      form.append('update_page_id', updatePageId);
    }
    if (replaceDocumentId) {
      form.append('replace_document_id', replaceDocumentId);
    }

    let ragDocumentId: string;
    try {
      const res = await fetch(`${ragBaseUrl}/ingest/pdf`, {
        method: 'POST',
        headers: ragHeaders,
        body: form,
        signal: AbortSignal.timeout(RAG_FORWARD_TIMEOUT_MS),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '(unreadable)');
        const ragError = this.parseRagIngestError(res.status, text);
        const message = `RAG service responded HTTP ${res.status}: ${ragError.message}`;

        if (!ragError.retryable) {
          this.logger.error(
            `[fs-processor] non-retryable RAG ingest failure for node=${nodeId} file="${originalFilename}": ${message}`,
          );
          await this.fsNodeRepo.updateStatus(
            nodeId,
            workspaceId,
            NodeStatus.ERROR,
            `RAG ingest failed: ${message}`,
          );
          await this.afterNodeSettled(treeId, workspaceId, spaceId, creatorId);
          return;
        }

        throw new Error(message);
      }

      const json = await res.json() as { document_id: string; job_id: string };
      ragDocumentId = json.document_id;
    } catch (err) {
      this.logger.error(
        `[fs-processor] RAG ingest failed for node=${nodeId} file="${originalFilename}": ${err}`,
      );
      await this.fsNodeRepo.updateStatus(
        nodeId,
        workspaceId,
        NodeStatus.PENDING,
        `RAG ingest failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }

    // Persist the RAG id before cleanup. If deletion fails, the retry can resume
    // at cleanup without creating a duplicate RAG document or Docmost page.
    await this.fsNodeRepo.update(nodeId, workspaceId, {
      ragDocumentId,
      errorMessage: null,
    });

    try {
      await this.deleteSource(storageKey, nodeId);
      await this.fsNodeRepo.update(nodeId, workspaceId, {
        storageKey: null,
        status: NodeStatus.READY,
        errorMessage: null,
      });
    } catch (err) {
      await this.fsNodeRepo.updateStatus(
        nodeId,
        workspaceId,
        NodeStatus.PENDING,
        `Source cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }

    this.logger.log(
      `[fs-processor] node=${nodeId} type=${nodeType} ragDoc=${ragDocumentId} DONE`,
    );

    await this.afterNodeSettled(treeId, workspaceId, spaceId, creatorId);
    await this.fsTreeRepo.reconcileScaffoldVersion(treeId, workspaceId);
  }

  private parseRagIngestError(status: number, body: string): RagIngestError {
    let message = body || 'RAG ingest failed';
    let retryable = status >= 500 || status === 408 || status === 409 || status === 429;

    try {
      const parsed = JSON.parse(body) as {
        detail?: string | { message?: string; retryable?: boolean };
      };

      if (typeof parsed.detail === 'string') {
        message = parsed.detail;
      } else if (parsed.detail && typeof parsed.detail === 'object') {
        message = parsed.detail.message || message;
        if (typeof parsed.detail.retryable === 'boolean') {
          retryable = parsed.detail.retryable;
        }
      }
    } catch {
      // Keep the raw response body when RAG returns a plain-text error.
    }

    const normalized = message.toLowerCase();
    if (
      status === 401 ||
      status === 403 ||
      normalized.includes('insufficient_quota') ||
      normalized.includes('out of quota') ||
      normalized.includes('invalid') ||
      normalized.includes('unauthorized')
    ) {
      retryable = false;
    }

    return { message, retryable };
  }

  private async processRagPoll(job: Job<FsPollRagJobData>): Promise<void> {
    const { nodeId, workspaceId, documentId, jobId } = job.data;
    const node = await this.fsNodeRepo.findById(nodeId, workspaceId);
    if (!node) return;
    if (node.status === NodeStatus.READY || node.status === NodeStatus.ERROR) return;

    const status = await this.getRagJobStatus(jobId, workspaceId);
    if (status.status === 'done') {
      await this.uploadSyncService.markNodeReady({
        nodeId,
        workspaceId,
        documentId: status.document_id || documentId,
        jobId,
      });
      this.logger.log(`[fs-rag-poll] node=${nodeId} job=${jobId} done`);
      return;
    }

    if (status.status === 'failed') {
      await this.uploadSyncService.markNodeError({
        nodeId,
        workspaceId,
        errorMessage: status.error || 'RAG ingestion failed',
      });
      this.logger.warn(`[fs-rag-poll] node=${nodeId} job=${jobId} failed`);
      return;
    }

    throw new Error(`RAG job ${jobId} is still ${status.status}`);
  }

  private async getRagJobStatus(
    jobId: string,
    workspaceId: string,
  ): Promise<{ document_id: string; status: string; error?: string | null }> {
    const ragBaseUrl = this.environmentService.getRagServiceUrl().replace(/\/$/, '');
    const ragToken = this.environmentService.getRagInternalToken();
    const headers: Record<string, string> = ragToken
      ? { 'x-internal-rag-token': ragToken }
      : {};
    const res = await fetch(
      `${ragBaseUrl}/ingest/status/${encodeURIComponent(jobId)}?workspace_id=${encodeURIComponent(workspaceId)}`,
      { headers },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '(unreadable)');
      throw new Error(`RAG job status failed HTTP ${res.status}: ${text}`);
    }
    return res.json();
  }

  private async deleteSource(storageKey: string, nodeId: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= SOURCE_DELETE_ATTEMPTS; attempt++) {
      try {
        await this.storageService.delete(storageKey);
        this.logger.log(`[fs-processor] source deleted node=${nodeId} key="${storageKey}"`);
        return;
      } catch (err) {
        lastError = err;
        this.logger.warn(
          `[fs-processor] source delete failed node=${nodeId} attempt=${attempt}/${SOURCE_DELETE_ATTEMPTS}: ${err}`,
        );
        if (attempt < SOURCE_DELETE_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 2 ** (attempt - 1) * 1000));
        }
      }
    }
    throw lastError;
  }

  // ---------------------------------------------------------------------------
  // Watchdog job: fires after a delay; rolls back if tree still isn't READY
  // ---------------------------------------------------------------------------

  private async processWatchdog(job: Job<FsWatchdogJobData>): Promise<void> {
    const { treeId, workspaceId, spaceId, creatorId, treeName } = job.data;

    const tree = await this.fsTreeRepo.findById(treeId, workspaceId);

    if (!tree) {
      // Tree was already rolled back or manually deleted
      this.logger.log(`[fs-watchdog] tree=${treeId} not found, skipping`);
      return;
    }

    if (tree.status === TreeStatus.READY) {
      this.logger.log(`[fs-watchdog] tree=${treeId} already READY, no action needed`);
      return;
    }

    this.logger.warn(
      `[fs-watchdog] tree=${treeId} status=${tree.status} after timeout — rolling back`,
    );

    await this.rollbackService.rollbackTree(
      treeId,
      workspaceId,
      creatorId,
      treeName,
      spaceId,
      'timeout',
    );
  }

  // ---------------------------------------------------------------------------
  // Shared post-settlement logic (called after every node reaches a terminal state)
  // ---------------------------------------------------------------------------

  /**
   * After any node transitions to READY or ERROR (terminal), reconcile the tree
   * status. If the tree is now fully complete:
   * - READY  → emit success notification to the creator
   * - PARTIAL → trigger immediate rollback (all retries exhausted, some nodes failed)
   */
  private async afterNodeSettled(
    treeId: string,
    workspaceId: string,
    spaceId: string,
    creatorId: string,
  ): Promise<void> {
    await this.fsService.reconcileTreeStatus(treeId, workspaceId);

    const tree = await this.fsTreeRepo.findById(treeId, workspaceId);
    if (!tree) return; // Already rolled back

    if (tree.status === TreeStatus.READY) {
      try {
        await this.wsService.emitToUsers([creatorId], {
          operation: 'fsIngestComplete',
          treeId,
          treeName: tree.name,
          spaceId,
        });
      } catch (err) {
        this.logger.warn(`[fs-processor] WS success notification failed tree=${treeId}: ${err}`);
      }
      return;
    }

    if (tree.status === TreeStatus.PARTIAL) {
      // All jobs have settled and at least one node failed — roll back immediately
      // rather than waiting for the watchdog.
      await this.rollbackService.rollbackTree(
        treeId,
        workspaceId,
        tree.creatorId,
        tree.name,
        tree.spaceId,
        'partial_failure',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // BullMQ worker event hooks
  // ---------------------------------------------------------------------------

  @OnWorkerEvent('active')
  onActive(job: Job) {
    if (job.name === QueueJob.FS_INGEST_PDF) {
      this.logger.debug(
        `[fs-processor] processing node=${job.data.nodeId} file="${job.data.originalFilename}"`,
      );
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job) {
    if (job.name === QueueJob.FS_POLL_RAG_JOB) {
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade >= maxAttempts && job.data?.nodeId) {
        await this.uploadSyncService.markNodeError({
          nodeId: job.data.nodeId,
          workspaceId: job.data.workspaceId,
          errorMessage: job.failedReason || 'RAG job status polling exhausted',
        });
      }
      return;
    }

    if (job.name !== QueueJob.FS_INGEST_PDF) return;

    this.logger.error(
      `[fs-processor] job failed node=${job.data?.nodeId} reason="${job.failedReason}" attempt=${job.attemptsMade}`,
    );

    // Fall back to FILE_SYSTEM_QUEUE default (3) when no per-job override is set.
    const maxAttempts = job.opts?.attempts ?? 3;
    if (job.attemptsMade >= maxAttempts && job.data?.treeId) {
      await this.fsNodeRepo.updateStatus(
        job.data.nodeId,
        job.data.workspaceId,
        NodeStatus.ERROR,
        job.failedReason || 'Ingestion failed after all retry attempts',
      );
      // All retries exhausted for this node. afterNodeSettled will reconcile
      // status and trigger rollback if the tree is now PARTIAL.
      await this.afterNodeSettled(
        job.data.treeId,
        job.data.workspaceId,
        job.data.spaceId,
        job.data.creatorId,
      );
    }
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job) {
    if (job.name === QueueJob.FS_INGEST_PDF) {
      this.logger.debug(`[fs-processor] completed node=${job.data?.nodeId}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
    }
  }
}
