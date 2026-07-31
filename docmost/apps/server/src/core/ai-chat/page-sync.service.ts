import { Injectable, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { RagService } from '../rag/rag.service';
import {
  jsonToMarkdown,
  tiptapExtensions,
} from '../../collaboration/collaboration.util';
import * as Y from 'yjs';
import { TiptapTransformer } from '@hocuspocus/transformer';

@Injectable()
export class PageSyncService {
  private readonly logger = new Logger(PageSyncService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly pageRepo: PageRepo,
    private readonly ragService: RagService,
  ) {}

  async syncPage(pageId: string, workspaceId: string): Promise<void> {
    if (!this.ragService.isConfigured()) {
      this.logger.debug('RAG service not configured, skipping sync');
      return;
    }

    try {
      const page = await this.pageRepo.findById(pageId, {
        includeContent: true,
        includeTextContent: true,
        includeYdoc: true,
      });

      if (!page) {
        this.logger.debug(`Page ${pageId} not found`);
        return;
      }

      const effectiveWorkspaceId = workspaceId ?? page.workspaceId;
      if (!effectiveWorkspaceId) {
        this.logger.debug(`Page ${pageId} has no workspaceId`);
        return;
      }

      // Convert ProseMirror JSON → markdown
      let markdown = '';
      if (page.title) markdown += `# ${page.title}\n\n`;

      if (page.content) {
        try {
          markdown += jsonToMarkdown(page.content);
        } catch (err) {
          this.logger.debug(
            `Page ${pageId}: jsonToMarkdown failed, using textContent`,
          );
          markdown += page.textContent ?? '';
        }
      } else if (page.textContent) {
        markdown += page.textContent;
      } else if (page.ydoc) {
        try {
          const doc = new Y.Doc();
          Y.applyUpdate(doc, new Uint8Array(page.ydoc));
          const proseMirrorJson = TiptapTransformer.fromYdoc(doc, 'default');
          if (proseMirrorJson?.content?.length > 0) {
            markdown += jsonToMarkdown(proseMirrorJson);
          }
        } catch (err) {
          this.logger.debug(
            `Page ${pageId}: failed to extract content from ydoc`,
          );
        }
      }

      if (!markdown.trim()) {
        this.logger.log(`Page ${pageId} has no content, skipping sync`);
        return;
      }

      const { jobId } = await this.ragService.syncPage({
        pageId,
        workspaceId: effectiveWorkspaceId,
        spaceId: (page as any).spaceId ?? null,
        content: markdown,
        title: page.title ?? pageId,
      });

      this.logger.log(`Synced page ${pageId} → RAG job ${jobId}`);
    } catch (err) {
      this.logger.error(
        `Failed to sync page ${pageId}: ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
    }
  }

  async deletePage(pageId: string, workspaceId?: string): Promise<void> {
    // Docmost's rag_documents live in a per-workspace Postgres schema that is
    // separate from the `pages` table, so the cross-schema FK CASCADE never
    // fires on page deletion. We must explicitly tell the RAG service to drop
    // the page's documents (which cascades to chunks/jobs/access in-schema).
    if (!this.ragService.isConfigured()) {
      this.logger.debug('RAG service not configured, skipping delete');
      return;
    }

    if (!workspaceId) {
      this.logger.warn(
        `Page ${pageId}: no workspaceId, skipping RAG delete`,
      );
      return;
    }

    try {
      const { deleted } = await this.ragService.deletePage(pageId, workspaceId);
      this.logger.log(
        `Deleted page ${pageId} from RAG (${deleted} document(s) removed)`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to delete page ${pageId} from RAG: ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
    }
  }

  async deleteSpace(spaceId: string, workspaceId?: string): Promise<void> {
    // Deleting a space cascade-deletes its pages in Docmost's public schema, but
    // the RAG documents live in a separate per-workspace schema with no
    // cross-schema FK, so we must explicitly tell the RAG service to drop every
    // document for the space (cascading to chunks/jobs/access in-schema).
    if (!this.ragService.isConfigured()) {
      this.logger.debug('RAG service not configured, skipping space delete');
      return;
    }

    if (!workspaceId) {
      this.logger.warn(`Space ${spaceId}: no workspaceId, skipping RAG delete`);
      return;
    }

    try {
      const { deleted } = await this.ragService.deleteSpace(
        spaceId,
        workspaceId,
      );
      this.logger.log(
        `Deleted space ${spaceId} from RAG (${deleted} document(s) removed)`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to delete space ${spaceId} from RAG: ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
    }
  }

  /**
   * Bulk-sync all pages in a workspace. Used on first setup or re-index.
   */
  async syncWorkspacePages(
    workspaceId: string,
    sinceMinutes?: number,
  ): Promise<void> {
    if (!this.ragService.isConfigured()) {
      this.logger.warn('RAG service not configured, skipping workspace sync');
      return;
    }

    this.logger.log(`Starting workspace sync for workspace ${workspaceId}`);

    let query = this.db
      .selectFrom('pages')
      .select(['id', 'workspaceId'])
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null);

    if (sinceMinutes) {
      const since = new Date(Date.now() - sinceMinutes * 60 * 1000);
      query = query.where('updatedAt', '>=', since);
    }

    const pages = await query.execute();
    this.logger.log(`Found ${pages.length} pages to sync`);

    const batchSize = this.getPositiveIntEnv('RAG_BULK_SYNC_BATCH_SIZE', 5);
    const concurrency = this.getPositiveIntEnv('RAG_BULK_SYNC_CONCURRENCY', 1);
    let success = 0,
      fail = 0;
    for (let i = 0; i < pages.length; i += batchSize) {
      const batch = pages.slice(i, i + batchSize);
      await this.forEachLimited(batch, concurrency, async (p) => {
        try {
          await this.syncPage(p.id, p.workspaceId);
          success++;
        } catch {
          fail++;
        }
      });
    }

    this.logger.log(
      `Workspace sync done: ${success} succeeded, ${fail} failed`,
    );
  }

  private getPositiveIntEnv(name: string, fallback: number): number {
    const parsed = parseInt(process.env[name] ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  private async forEachLimited<T>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<void>,
  ): Promise<void> {
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < items.length) {
          const item = items[nextIndex++];
          await fn(item);
        }
      }),
    );
  }
}
