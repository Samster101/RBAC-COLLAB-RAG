/**
 * Bulk-sync all existing wiki pages to the custom RAG service.
 *
 * Dev (from repo root):
 *   cd docmost/apps/server && pnpm rag:bulk-sync
 *
 * Flags:
 *   --force          Re-sync pages that were already synced
 *   --since <mins>   Only sync pages updated in the last N minutes
 *   --workspace <id> Override WIKI_WORKSPACE_ID env var
 *   --concurrency <n> Number of pages to sync at once (default: 1)
 *   --batch-size <n> Number of pages to show in each progress batch (default: 5)
 *   --timeout-ms <n> Per-page RAG request timeout (default: 300000)
 */

import * as path from 'path';
import * as dotenv from 'dotenv';
import postgres from 'postgres';
import * as Y from 'yjs';
import { TiptapTransformer } from '@hocuspocus/transformer';
import { jsonToMarkdown } from '../../../collaboration/collaboration.util';
import { log } from './logger';

dotenv.config({ path: path.resolve(__dirname, '../../../../../../../.env') });

const RAG_URL = (
  process.env.RAG_SERVICE_URL ?? 'http://localhost:8000'
).replace(/\/$/, '');
const RAG_INTERNAL_TOKEN = process.env.RAG_INTERNAL_TOKEN ?? '';
const RAG_HEADERS: Record<string, string> = RAG_INTERNAL_TOKEN
  ? { 'x-internal-rag-token': RAG_INTERNAL_TOKEN }
  : {};
const WORKSPACE_ID =
  process.argv.find((_, i) => process.argv[i - 1] === '--workspace') ??
  process.env.WIKI_WORKSPACE_ID ??
  '';
const DATABASE_URL = process.env.DATABASE_URL ?? '';

if (!WORKSPACE_ID || !DATABASE_URL) {
  log.error(
    'Missing required env vars: WIKI_WORKSPACE_ID (or --workspace <id>), DATABASE_URL',
  );
  process.exit(1);
}

const cleanDbUrl = DATABASE_URL.replace(/\?schema=public$/, '').replace(
  /&schema=public/,
  '',
);
const sql = postgres(cleanDbUrl, { max: 3 });

const FORCE = process.argv.includes('--force');
const SINCE_IDX = process.argv.indexOf('--since');
const SINCE_MINS =
  SINCE_IDX !== -1 ? parseInt(process.argv[SINCE_IDX + 1], 10) : null;
const BATCH_SIZE = getPositiveIntArg(
  '--batch-size',
  process.env.RAG_BULK_SYNC_BATCH_SIZE,
  5,
);
const CONCURRENCY = getPositiveIntArg(
  '--concurrency',
  process.env.RAG_BULK_SYNC_CONCURRENCY,
  1,
);
const REQUEST_TIMEOUT_MS = getPositiveIntArg(
  '--timeout-ms',
  process.env.RAG_BULK_SYNC_TIMEOUT_MS,
  300_000,
);

interface SyncResult {
  jobId: string;
  markdownLen: number;
  extractedVia: 'json' | 'text_content' | 'ydoc';
}

function getPositiveIntArg(
  flag: string,
  envValue: string | undefined,
  fallback: number,
): number {
  const flagIndex = process.argv.indexOf(flag);
  const raw = flagIndex !== -1 ? process.argv[flagIndex + 1] : envValue;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);

  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message) {
    return `${err.message}: ${cause.message}`;
  }

  return err.message;
}

async function withTimeout<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fn(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`rag-service request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function forEachLimited<T>(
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

async function syncPage(page: any): Promise<SyncResult> {
  let markdown = '';
  let extractedVia: SyncResult['extractedVia'] = 'json';

  if (page.title) markdown += `# ${page.title}\n\n`;

  if (page.content) {
    try {
      markdown += jsonToMarkdown(page.content);
      extractedVia = 'json';
    } catch {
      markdown += page.text_content?.toString() ?? '';
      extractedVia = 'text_content';
    }
  } else if (page.text_content) {
    markdown += page.text_content.toString();
    extractedVia = 'text_content';
  } else if (page.ydoc) {
    try {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(page.ydoc));
      const json = TiptapTransformer.fromYdoc(doc, 'default');
      if (json?.content?.length > 0) markdown += jsonToMarkdown(json);
      extractedVia = 'ydoc';
    } catch {
      /* no content */
    }
  }

  if (!markdown.trim()) throw new Error('no content');

  log.debug('extracted content', {
    page: page.title ?? page.id,
    via: extractedVia,
    markdownLen: markdown.length,
  });

  const form = new FormData();
  form.append('page_id', page.id);
  form.append('workspace_id', page.workspace_id);
  form.append('content', markdown);
  form.append('title', page.title ?? page.id);
  if (page.space_id) form.append('space_id', page.space_id);

  const res = await withTimeout(REQUEST_TIMEOUT_MS, (signal) =>
    fetch(`${RAG_URL}/ingest/page-sync`, {
      method: 'POST',
      headers: RAG_HEADERS,
      body: form,
      signal,
    }),
  );
  if (!res.ok)
    throw new Error(`rag-service ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return { jobId: data.job_id, markdownLen: markdown.length, extractedVia };
}

(async () => {
  const t_total = Date.now();

  log.info(`bulk-sync start`, {
    workspace: WORKSPACE_ID,
    ragUrl: RAG_URL,
    force: FORCE,
    sinceMins: SINCE_MINS ?? 'all',
    batchSize: BATCH_SIZE,
    concurrency: CONCURRENCY,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  });

  // Check RAG service health
  let healthData: Record<string, string> = {};
  try {
    const health = await fetch(`${RAG_URL}/health`);
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
    healthData = await health.json();
    log.info('rag service healthy', healthData);
  } catch (err) {
    log.error(`RAG service not reachable at ${RAG_URL}`, {
      error: (err as Error).message,
    });
    process.exit(1);
  }

  let query = sql`
    SELECT p.id, p.title, p.content, p.text_content, p.ydoc, p.workspace_id, p.space_id
    FROM pages p
    WHERE p.workspace_id = ${WORKSPACE_ID}
      AND p.deleted_at IS NULL
  `;

  if (SINCE_MINS) {
    const since = new Date(Date.now() - SINCE_MINS * 60 * 1000);
    log.info('filtering by recency', {
      sinceMins: SINCE_MINS,
      since: since.toISOString(),
    });
    query = sql`
      SELECT p.id, p.title, p.content, p.text_content, p.ydoc, p.workspace_id, p.space_id
      FROM pages p
      WHERE p.workspace_id = ${WORKSPACE_ID}
        AND p.deleted_at IS NULL
        AND p.updated_at >= ${since}
    `;
  }

  const pages = await query;
  log.info(`found pages`, { count: pages.length });

  // Unless --force, skip pages already indexed in rag_documents
  let alreadySynced = new Set<string>();
  if (!FORCE) {
    const synced = await sql`
      SELECT docmost_page_id::text FROM rag_documents
      WHERE workspace_id = ${WORKSPACE_ID} AND status = 'ready'
    `;
    alreadySynced = new Set(synced.map((r) => r.docmost_page_id));
    log.info('already synced (will skip)', { count: alreadySynced.size });
  }

  let success = 0,
    failed = 0,
    skipped = 0;
  const totalBatches = Math.ceil(pages.length / BATCH_SIZE);

  for (let i = 0; i < pages.length; i += BATCH_SIZE) {
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const batch = pages.slice(i, i + BATCH_SIZE);
    log.info(`batch ${batchNum}/${totalBatches}`, {
      pages: batch.map((p) => p.title ?? p.id),
    });

    await forEachLimited(batch, CONCURRENCY, async (page) => {
      if (alreadySynced.has(page.id)) {
        skipped++;
        log.debug('skipped (already synced)', { page: page.title ?? page.id });
        return;
      }

      const t_page = Date.now();
      try {
        const { jobId, markdownLen, extractedVia } = await syncPage(page);
        success++;
        log.info('synced', {
          page: page.title ?? page.id,
          jobId,
          markdownLen,
          via: extractedVia,
          elapsedMs: Date.now() - t_page,
        });
      } catch (err) {
        failed++;
        log.error('failed', {
          page: page.title ?? page.id,
          error: formatFetchError(err),
          elapsedMs: Date.now() - t_page,
        });
      }
    });
  }

  await sql.end();
  log.info('bulk-sync done', {
    synced: success,
    skipped,
    failed,
    totalElapsedMs: Date.now() - t_total,
  });

  process.exit(failed > 0 ? 1 : 0);
})();
