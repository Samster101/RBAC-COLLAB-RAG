import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  PayloadTooLargeException,
  Post,
  Req,
  UnsupportedMediaTypeException,
  UseGuards,
  Body,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
// Bring @fastify/multipart type augmentations for FastifyRequest into scope
import type { MultipartFile, MultipartValue } from '@fastify/multipart';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { User } from '@docmost/db/types/entity.types';
import { RagService } from './rag.service';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { SpaceRepo } from '@docmost/db/repos/space/space.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageAccessService } from '../page/page-access/page-access.service';
import SpaceAbilityFactory from '../casl/abilities/space-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../casl/interfaces/space-ability.type';
import { canUploadFiles } from '../../common/helpers/types/permission';
import { FileSystemUploadSyncService } from '../file-system/services/file-system-upload-sync.service';
import { FileSystemUploadRecoveryService } from '../file-system/services/file-system-upload-recovery.service';

// ── Security constants ────────────────────────────────────────────────────────

/** First four bytes of every valid PDF: %PDF */
const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46]);

/** Hard per-file ceiling: 50 MB. Fastify's soft cap matches this. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Hard batch ceiling: 250 MB across all files in one request. */
const MAX_TOTAL_BYTES = 250 * 1024 * 1024;

/** Maximum number of PDF file parts per batch request. */
const MAX_FILE_COUNT = 25;

/** Timeout for forwarding fetch calls to the rag-service. */
const RAG_FORWARD_TIMEOUT_MS = 5 * 60 * 1000;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Strip characters that are dangerous in filenames or HTTP headers, clamp
 * length, and guarantee a non-empty result.
 */
function sanitizeFilename(raw: string | undefined): string {
  const name = (raw ?? '')
    .replace(/[/\\?%*:|"<>\0]/g, '_') // path-traversal & header-injection chars
    .replace(/\.\./g, '_')             // prevent .. sequences
    .replace(/^\.+/, '')               // strip leading dots (hidden-file trick)
    .trim()
    .slice(0, 255);
  return name || 'upload.pdf';
}

/**
 * Validate the first four bytes against the PDF magic number.
 * Throws BadRequestException so the HTTP status code is correct.
 */
function assertPdfMagicBytes(buf: Buffer, filename: string): void {
  if (buf.length < 4 || !buf.subarray(0, 4).equals(PDF_MAGIC)) {
    throw new BadRequestException(
      `"${filename}" is not a valid PDF file (magic byte check failed)`,
    );
  }
}

// ── Controller ────────────────────────────────────────────────────────────────

@UseGuards(JwtAuthGuard)
@Controller('rag')
export class RagUploadController {
  private readonly logger = new Logger(RagUploadController.name);

  constructor(
    private readonly ragService: RagService,
    private readonly environmentService: EnvironmentService,
    private readonly spaceRepo: SpaceRepo,
    private readonly pageRepo: PageRepo,
    private readonly pageAccessService: PageAccessService,
    private readonly spaceAbility: SpaceAbilityFactory,
    private readonly uploadSyncService: FileSystemUploadSyncService,
    private readonly uploadRecoveryService: FileSystemUploadRecoveryService,
  ) {}

  private get ragBaseUrl(): string {
    return this.environmentService.getRagServiceUrl().replace(/\/$/, '');
  }

  private get ragInternalHeaders(): Record<string, string> {
    const token = this.environmentService.getRagInternalToken();
    return token ? { 'x-internal-rag-token': token } : {};
  }

  private async assertCanUploadToDestination(
    user: User,
    opts: { spaceId?: string; parentPageId?: string; buildPage?: boolean },
  ): Promise<void> {
    if (!canUploadFiles(user.role)) {
      throw new ForbiddenException(
        'Members do not have permission to upload files',
      );
    }

    if (!opts.spaceId) {
      if (opts.buildPage || opts.parentPageId) {
        throw new BadRequestException('spaceId is required when creating pages from PDFs');
      }
      return;
    }

    const space = await this.spaceRepo.findById(opts.spaceId, user.workspaceId);
    if (!space) {
      throw new NotFoundException('Target space not found');
    }

    if (opts.parentPageId) {
      const parentPage = await this.pageRepo.findById(opts.parentPageId);
      if (
        !parentPage ||
        parentPage.deletedAt ||
        parentPage.workspaceId !== user.workspaceId ||
        parentPage.spaceId !== opts.spaceId
      ) {
        throw new NotFoundException('Parent page not found');
      }
      await this.pageAccessService.validateCanEdit(parentPage, user);
      return;
    }

    const ability = await this.spaceAbility.createForUser(user, opts.spaceId);
    if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }
  }

  // ── Single-file upload (JSON / base64 — existing path, unchanged) ─────────

  @Post('upload')
  @HttpCode(HttpStatus.OK)
  async uploadPdf(
    @AuthUser() user: User,
    @Body() body: {
      filename: string;
      fileBase64: string;
      spaceId?: string;
      title?: string;
      buildPage?: boolean;
      parentPageId?: string;
    },
  ): Promise<{ jobId: string; documentId: string }> {
    if (!body.filename || !body.fileBase64) {
      throw new BadRequestException('filename and fileBase64 are required');
    }

    await this.assertCanUploadToDestination(user, {
      spaceId: body.spaceId,
      parentPageId: body.parentPageId,
      buildPage: body.buildPage,
    });

    const fileBuffer = Buffer.from(body.fileBase64, 'base64');
    const fsNode = body.spaceId
      ? await this.uploadSyncService.createPdfUploadNode({
          filename: body.filename,
          spaceId: body.spaceId,
          workspaceId: user.workspaceId,
          creatorId: user.id,
        })
      : null;
    const form = new FormData();
    const blob = new Blob([fileBuffer], { type: 'application/pdf' });
    form.append('file', blob, body.filename);
    form.append('workspace_id', user.workspaceId);
    if (body.spaceId) form.append('space_id', body.spaceId);
    if (body.title) form.append('title', body.title);
    form.append('created_by', user.id);
    if (body.buildPage) form.append('build_page', 'true');
    if (body.parentPageId) form.append('parent_page_id', body.parentPageId);
    if (fsNode) form.append('fs_node_id', fsNode.id);

    try {
      const res = await fetch(`${this.ragBaseUrl}/ingest/pdf`, {
        method: 'POST',
        headers: this.ragInternalHeaders,
        body: form,
        signal: AbortSignal.timeout(RAG_FORWARD_TIMEOUT_MS),
      });

      if (!res.ok) {
        const text = await res.text();
        throw new BadRequestException(`Ingestion failed: ${text}`);
      }

      const json = await res.json();
      if (fsNode) {
        await this.uploadSyncService.markNodeReady({
          nodeId: fsNode.id,
          workspaceId: user.workspaceId,
          documentId: json.document_id,
          jobId: json.job_id,
        });
      }
      return { jobId: json.job_id, documentId: json.document_id };
    } catch (err) {
      if (fsNode) {
        await this.uploadSyncService.discardNode({
          nodeId: fsNode.id,
          workspaceId: user.workspaceId,
        });
      }
      throw err;
    }
  }

  // ── Batch upload — real multipart streaming, no base64 ───────────────────

  /**
   * Accept a multipart/form-data request containing one or more PDF files and
   * forward them directly to the rag-service batch endpoint.
   *
   * Security layers, applied in order during streaming:
   *   1. Content-Type enforcement (must be multipart/form-data)
   *   2. File-count limit  (MAX_FILE_COUNT = 25)
   *   3. Per-file size limit enforced while streaming (MAX_FILE_BYTES = 50 MB)
   *   4. Total-batch size limit enforced while streaming (MAX_TOTAL_BYTES = 250 MB)
   *   5. PDF magic-byte validation on the fully collected buffer
   *   6. Filename sanitisation (path-traversal and header-injection chars stripped)
   *
   * Expected form fields:
   *   files        — one or more PDF file parts (field name repeated per file)
   *   spaceId      — destination space UUID (optional)
   *   buildPage    — "true" to trigger AI page creation (optional)
   *   parentPageId — parent page for created pages (optional)
   */
  @Post('upload/batch')
  @HttpCode(HttpStatus.OK)
  async uploadPdfBatch(
    @Req() req: FastifyRequest,
    @AuthUser() user: User,
  ) {
    // Check the header directly — more reliable than the plugin's isMultipart()
    // helper, which can return false if the Content-Type header is missing or
    // was overridden (e.g. axios default "application/json" on POST requests).
    const contentType = (req.headers['content-type'] as string | undefined) ?? '';
    if (!contentType.includes('multipart/form-data')) {
      throw new UnsupportedMediaTypeException(
        `Content-Type must be multipart/form-data (received: ${contentType || 'none'})`,
      );
    }

    // Store files as ArrayBuffer for type-safe Blob construction later.
    // Buffer<ArrayBufferLike> is not directly assignable to BlobPart in strict
    // TypeScript, but ArrayBuffer is — so we copy once here and stay clean.
    interface CollectedFile { filename: string; data: ArrayBuffer; fsNodeId?: string }
    const collectedFiles: CollectedFile[] = [];
    const fields: Record<string, string> = {};
    let totalBytes = 0;

    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const filePart = part as MultipartFile;

          if (collectedFiles.length >= MAX_FILE_COUNT) {
            filePart.file.resume(); // drain to release stream resources
            throw new BadRequestException(
              `Too many files: limit is ${MAX_FILE_COUNT} per request`,
            );
          }

          const filename = sanitizeFilename(filePart.filename);
          const chunks: Buffer[] = [];
          let fileBytes = 0;

          for await (const chunk of filePart.file) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            fileBytes += buf.byteLength;
            totalBytes += buf.byteLength;

            if (fileBytes > MAX_FILE_BYTES) {
              filePart.file.resume();
              throw new PayloadTooLargeException(
                `"${filename}" exceeds the ${MAX_FILE_BYTES / 1024 / 1024} MB per-file limit`,
              );
            }
            if (totalBytes > MAX_TOTAL_BYTES) {
              filePart.file.resume();
              throw new PayloadTooLargeException(
                `Batch exceeds the ${MAX_TOTAL_BYTES / 1024 / 1024} MB total size limit`,
              );
            }

            chunks.push(buf);
          }

          // Safety net: Fastify marks truncated streams when its own limit fires
          if ((filePart.file as any).truncated) {
            throw new PayloadTooLargeException(
              `"${filename}" exceeded the server file-size limit`,
            );
          }

          const nodeBuf = Buffer.concat(chunks);
          assertPdfMagicBytes(nodeBuf, filename);

          // Copy into a standalone ArrayBuffer so Blob construction is type-safe
          const data = new ArrayBuffer(nodeBuf.byteLength);
          new Uint8Array(data).set(nodeBuf);
          collectedFiles.push({ filename, data });

          this.logger.log(
            `[batch] received "${filename}" — ${(fileBytes / 1024).toFixed(1)} KB`,
          );
        } else {
          const fieldPart = part as MultipartValue;
          fields[fieldPart.fieldname] = String(fieldPart.value);
        }
      }
    } catch (err) {
      // Re-throw HTTP exceptions we intentionally raised
      if (
        err instanceof BadRequestException ||
        err instanceof PayloadTooLargeException ||
        err instanceof UnsupportedMediaTypeException
      ) {
        throw err;
      }
      this.logger.error('Multipart parse error during batch upload', err);
      throw new BadRequestException('Failed to parse multipart request');
    }

    if (collectedFiles.length === 0) {
      throw new BadRequestException('No valid PDF files provided');
    }

    this.logger.log(
      `[batch] forwarding ${collectedFiles.length} file(s) ` +
      `(${(totalBytes / 1024 / 1024).toFixed(1)} MB total) ` +
      `— workspace=${user.workspaceId}`,
    );

    await this.assertCanUploadToDestination(user, {
      spaceId: fields.spaceId,
      parentPageId: fields.parentPageId,
      buildPage: fields.buildPage === 'true',
    });

    if (fields.spaceId) {
      for (const f of collectedFiles) {
        const node = await this.uploadSyncService.createPdfUploadNode({
          filename: f.filename,
          spaceId: fields.spaceId,
          workspaceId: user.workspaceId,
          creatorId: user.id,
        });
        f.fsNodeId = node.id;
      }
    }

    // ── Forward to rag-service as a single multipart request ──────────────

    const form = new FormData();

    for (const f of collectedFiles) {
      form.append('files', new Blob([f.data], { type: 'application/pdf' }), f.filename);
      if (f.fsNodeId) form.append('fs_node_ids', f.fsNodeId);
    }

    form.append('workspace_id', user.workspaceId);
    form.append('created_by', user.id);
    if (fields.spaceId) form.append('space_id', fields.spaceId);
    if (fields.buildPage === 'true') form.append('build_page', 'true');
    if (fields.parentPageId) form.append('parent_page_id', fields.parentPageId);

    try {
      const ragRes = await fetch(`${this.ragBaseUrl}/ingest/pdf/batch`, {
        method: 'POST',
        headers: this.ragInternalHeaders,
        body: form,
        signal: AbortSignal.timeout(RAG_FORWARD_TIMEOUT_MS),
      });

      if (!ragRes.ok) {
        const text = await ragRes.text();
        this.logger.error(
          `[batch] rag-service responded HTTP ${ragRes.status}: ${text}`,
        );
        throw new BadRequestException(`Batch ingestion failed: ${text}`);
      }

      const result = await ragRes.json();
      for (const [index, item] of (result.items ?? []).entries()) {
        const matched = collectedFiles[index];
        if (!matched?.fsNodeId) continue;
        if (item.document_id) {
          await this.uploadSyncService.markNodeQueued({
            nodeId: matched.fsNodeId,
            workspaceId: user.workspaceId,
            documentId: item.document_id,
            jobId: item.job_id,
          });
          if (item.job_id) {
            await this.uploadRecoveryService.enqueuePollForNode({
              nodeId: matched.fsNodeId,
              workspaceId: user.workspaceId,
              documentId: item.document_id,
              jobId: item.job_id,
            });
          }
        } else if (item.error) {
          await this.uploadSyncService.discardNode({
            nodeId: matched.fsNodeId,
            workspaceId: user.workspaceId,
          });
        }
      }
      return result;
    } catch (err) {
      for (const f of collectedFiles) {
        if (!f.fsNodeId) continue;
        await this.uploadSyncService.discardNode({
          nodeId: f.fsNodeId,
          workspaceId: user.workspaceId,
        });
      }
      throw err;
    }
  }

  // ── Status polling ────────────────────────────────────────────────────────

  @Get('status/:jobId')
  @HttpCode(HttpStatus.OK)
  async getJobStatus(
    @Param('jobId') jobId: string,
    @AuthUser() user: User,
  ) {
    try {
      return await this.ragService.getJobStatus(jobId, user.workspaceId);
    } catch (err) {
      this.logger.warn(`getJobStatus failed for ${jobId}: ${err}`);
      throw new NotFoundException(`Job ${jobId} not found`);
    }
  }

  // ── Health check ──────────────────────────────────────────────────────────

  @Get('health')
  @HttpCode(HttpStatus.OK)
  async getRagHealth() {
    return this.ragService.getHealth();
  }
}
