import { Injectable, Logger } from '@nestjs/common';
import { EnvironmentService } from '../../integrations/environment/environment.service';

export interface RagChunkResult {
  chunk_id: string;
  document_id: string;
  content: string;
  section_path: string[];
  page_number: number | null;
  score: number;
  parent_content: string | null;
}

export interface RagCitationSource {
  sourceId: string;
  chunkId: string;
  documentId: string;
  pageId: string | null;
  title: string;
  sectionPath: string[];
  pageNumber: number | null;
  score: number;
}

export interface RagJobStatus {
  job_id: string;
  document_id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  error: string | null;
}

@Injectable()
export class RagService {
  private readonly logger = new Logger(RagService.name);

  constructor(private readonly environmentService: EnvironmentService) {}

  private get baseUrl(): string {
    return this.environmentService.getRagServiceUrl().replace(/\/$/, '');
  }

  /**
   * Header that authenticates this service to the RAG service. Every functional
   * RAG route requires it (the RAG side validates with a constant-time compare).
   */
  private get internalHeaders(): Record<string, string> {
    const token = this.environmentService.getRagInternalToken();
    return token ? { 'x-internal-rag-token': token } : {};
  }

  isConfigured(): boolean {
    return this.environmentService.isRagServiceConfigured();
  }

  /**
   * Stream a RAG chat completion from the rag-service.
   * The rag-service handles retrieval + LLM internally and returns SSE.
   * We read the SSE stream and forward individual content deltas via onChunk.
   */
  async streamChat(opts: {
    messages: Array<{ role: string; content: string }>;
    workspaceId: string;
    spaceIds?: string[];
    onChunk: (delta: string) => void;
    onSources?: (sources: RagCitationSource[]) => void;
    signal?: AbortSignal;
  }): Promise<void> {
    const { messages, workspaceId, spaceIds, onChunk, onSources, signal } =
      opts;

    const res = await fetch(`${this.baseUrl}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.internalHeaders },
      body: JSON.stringify({
        messages,
        space_ids: spaceIds ?? [],
        workspace_id: workspaceId,
        stream: true,
      }),
      signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`RAG service chat failed (${res.status}): ${text}`);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('RAG service response body is not readable');

    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const raw = trimmed.slice(5).trim();
          if (raw === '[DONE]') return;
          try {
            const parsed = JSON.parse(raw);
            if (parsed.type === 'content' && parsed.text) {
              onChunk(parsed.text);
            }
            if (parsed.type === 'sources' && Array.isArray(parsed.sources)) {
              onSources?.(parsed.sources);
            }
            if (parsed.type === 'error') {
              throw new Error(`RAG service error: ${parsed.message}`);
            }
          } catch (e) {
            if (e instanceof SyntaxError) continue;
            throw e;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Sync a Docmost page to the RAG pipeline.
   * Called by page-sync.service on every page update.
   */
  async syncPage(opts: {
    pageId: string;
    workspaceId: string;
    spaceId: string | null;
    content: string;
    title: string;
  }): Promise<{ jobId: string; documentId: string }> {
    const form = new FormData();
    form.append('page_id', opts.pageId);
    form.append('workspace_id', opts.workspaceId);
    form.append('content', opts.content);
    form.append('title', opts.title);
    if (opts.spaceId) form.append('space_id', opts.spaceId);

    const res = await fetch(`${this.baseUrl}/ingest/page-sync`, {
      method: 'POST',
      headers: this.internalHeaders,
      body: form,
    });

    if (res.status === 409) {
      // A concurrent sync is already running for this page; the in-flight request
      // will complete the indexing, so this is a safe no-op.
      return { jobId: '', documentId: '' };
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`RAG page sync failed (${res.status}): ${text}`);
    }

    const json = await res.json();
    return { jobId: json.job_id, documentId: json.document_id };
  }

  /**
   * Delete every RAG document for a Docmost page. Called when the page is
   * deleted or soft-deleted (via the UI or scaffolding). Idempotent on the RAG
   * side: a page that was never indexed returns { deleted: 0 }.
   */
  async deletePage(
    pageId: string,
    workspaceId: string,
  ): Promise<{ deleted: number }> {
    const res = await fetch(
      `${this.baseUrl}/ingest/page/${encodeURIComponent(pageId)}?workspace_id=${encodeURIComponent(workspaceId)}`,
      { method: 'DELETE', headers: this.internalHeaders },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`RAG page delete failed (${res.status}): ${text}`);
    }

    const json = await res.json();
    return { deleted: json.deleted ?? 0 };
  }

  /**
   * Delete every RAG document for a Docmost space. Called when the space is
   * deleted (which cascade-deletes its pages in Docmost's public schema). The
   * rag_documents live in a separate per-workspace schema with no cross-schema
   * FK back to spaces, so this explicit call is what actually clears the index.
   * Idempotent: a space with nothing indexed returns { deleted: 0 }.
   */
  async deleteSpace(
    spaceId: string,
    workspaceId: string,
  ): Promise<{ deleted: number }> {
    const res = await fetch(
      `${this.baseUrl}/ingest/space/${encodeURIComponent(spaceId)}?workspace_id=${encodeURIComponent(workspaceId)}`,
      { method: 'DELETE', headers: this.internalHeaders },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`RAG space delete failed (${res.status}): ${text}`);
    }

    const json = await res.json();
    return { deleted: json.deleted ?? 0 };
  }

  /**
   * Get the status of an ingest job.
   */
  async getJobStatus(
    jobId: string,
    workspaceId?: string,
  ): Promise<RagJobStatus> {
    const url = workspaceId
      ? `${this.baseUrl}/ingest/status/${jobId}?workspace_id=${encodeURIComponent(workspaceId)}`
      : `${this.baseUrl}/ingest/status/${jobId}`;
    const res = await fetch(url, { headers: this.internalHeaders });
    if (!res.ok) {
      const body = await res.text().catch(() => '(unreadable)');
      this.logger.error(
        `rag-service returned HTTP ${res.status} for job ${jobId}: ${body}`,
      );
      throw new Error(
        `rag-service status check failed with HTTP ${res.status}`,
      );
    }
    return res.json();
  }

  /**
   * Provision an isolated Postgres schema for a new workspace.
   * Non-blocking — logs errors but does not throw so workspace creation is never blocked.
   */
  async provisionWorkspace(workspaceId: string): Promise<void> {
    try {
      const res = await fetch(
        `${this.baseUrl}/workspace/${encodeURIComponent(workspaceId)}/provision`,
        { method: 'POST', headers: this.internalHeaders },
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '(unreadable)');
        this.logger.error(
          `RAG workspace provision failed for ${workspaceId} (HTTP ${res.status}): ${body}`,
        );
      } else {
        this.logger.log(`RAG schema provisioned for workspace ${workspaceId}`);
      }
    } catch (err) {
      this.logger.error(
        `RAG workspace provision error for ${workspaceId}: ${err}`,
      );
    }
  }

  /**
   * Fetch the rag-service health endpoint.
   */
  async getHealth(): Promise<{
    status: string;
    db: string;
    version: string;
    embedder: string;
  }> {
    try {
      const res = await fetch(`${this.baseUrl}/health`);
      return res.json();
    } catch {
      return {
        status: 'unreachable',
        db: 'unknown',
        version: 'unknown',
        embedder: 'unknown',
      };
    }
  }
}
