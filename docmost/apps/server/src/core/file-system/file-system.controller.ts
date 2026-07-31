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
  Res,
  UnsupportedMediaTypeException,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { MultipartFile, MultipartValue } from '@fastify/multipart';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { User } from '@docmost/db/types/entity.types';
import { FileSystemService } from './services/file-system.service';
import { FileSystemExportService } from './services/file-system-export.service';
import { FileSystemReingestService } from './services/file-system-reingest.service';
import { FileSystemScaffoldParserService } from './services/file-system-scaffold-parser.service';
import { FileSystemUploadSyncService } from './services/file-system-upload-sync.service';
import { FileSystemPageSyncService } from './services/file-system-page-sync.service';
import { FsTreeRepo } from './repos/fs-tree.repo';
import { FsNodeRepo } from './repos/fs-node.repo';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import SpaceAbilityFactory from '../casl/abilities/space-ability.factory';
import { SpaceRepo } from '@docmost/db/repos/space/space.repo';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../casl/interfaces/space-ability.type';
import { canUploadFiles } from '../../common/helpers/types/permission';

@UseGuards(JwtAuthGuard)
@Controller('file-system')
export class FileSystemController {
  private readonly logger = new Logger(FileSystemController.name);

  constructor(
    private readonly fsService: FileSystemService,
    private readonly fsExportService: FileSystemExportService,
    private readonly fsReingestService: FileSystemReingestService,
    private readonly scaffoldParser: FileSystemScaffoldParserService,
    private readonly uploadSyncService: FileSystemUploadSyncService,
    private readonly pageSyncService: FileSystemPageSyncService,
    private readonly fsTreeRepo: FsTreeRepo,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly environmentService: EnvironmentService,
    private readonly spaceAbility: SpaceAbilityFactory,
    private readonly spaceRepo: SpaceRepo,
  ) {}

  /**
   * Ingest a folder structure as a ZIP archive.
   *
   * Multipart fields:
   *   file     — the .zip file (required)
   *   spaceId  — destination space UUID (required)
   *   name     — display name for the file system (optional, defaults to zip filename)
   */
  @Post('ingest')
  @HttpCode(HttpStatus.ACCEPTED)
  async ingest(
    @Req() req: FastifyRequest,
    @AuthUser() user: User,
  ) {
    if (!canUploadFiles(user.role)) {
      throw new ForbiddenException(
        'Members do not have permission to upload files',
      );
    }

    const { zipBuffer, zipFilename, fields } = await this.parseMultipart(req);

    const spaceId = fields.spaceId?.trim();
    if (!spaceId) {
      throw new BadRequestException('spaceId is required');
    }

    const space = await this.spaceRepo.findById(spaceId, user.workspaceId);
    if (!space) {
      throw new NotFoundException('Space not found');
    }

    const ability = await this.spaceAbility.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
      throw new ForbiddenException(
        'You do not have permission to create pages in this space',
      );
    }

    // Auto-detect scaffold ZIPs and route them to reingest instead of creating a new tree.
    const scaffoldVersion = await this.scaffoldParser.peekScaffoldVersion(zipBuffer);
    if (scaffoldVersion) {
      const matchingTree = await this.fsTreeRepo.findByScaffoldVersion(
        scaffoldVersion,
        user.workspaceId,
      );
      if (matchingTree) {
        this.logger.log(
          `[fs-ingest] detected scaffold v=${scaffoldVersion} → routing to reingest for tree=${matchingTree.id}`,
        );
        return this.fsReingestService.reingest({
          treeId: matchingTree.id,
          workspaceId: user.workspaceId,
          spaceId: matchingTree.spaceId!,
          creatorId: user.id,
          zipBuffer,
        });
      }
      // Scaffold has a version marker but no matching tree in this workspace.
      // Refuse to create a new tree from it — it belongs elsewhere.
      throw new BadRequestException(
        `This file is a scaffold export (v=${scaffoldVersion}) but no matching file system was found in this workspace. ` +
        'Re-ingest it from the correct workspace, or export a fresh scaffold from this workspace first.',
      );
    }

    const name =
      (fields.name?.trim() || zipFilename.replace(/\.zip$/i, '')) || 'Untitled';

    return this.fsService.ingest({
      zipBuffer,
      name,
      spaceId,
      workspaceId: user.workspaceId,
      creatorId: user.id,
    });
  }

  /**
   * Re-ingest a modified scaffold ZIP against an existing file system tree.
   * The scaffold is the output of GET /:treeId/export, optionally edited:
   *   - .txt stubs kept in place  → no change (or path/order update if moved)
   *   - .txt stub removed         → node soft-deleted
   *   - .pdf file added           → new PDF ingested / existing replaced
   *   - new directory added       → new folder + Docmost page created
   */
  @Post(':treeId/reingest')
  @HttpCode(HttpStatus.ACCEPTED)
  async reingest(
    @Param('treeId') treeId: string,
    @Req() req: FastifyRequest,
    @AuthUser() user: User,
  ) {
    if (!canUploadFiles(user.role)) {
      throw new ForbiddenException(
        'Members do not have permission to upload files',
      );
    }

    const tree = await this.fsTreeRepo.findById(treeId, user.workspaceId);
    if (!tree) throw new NotFoundException('File system tree not found');

    const ability = await this.spaceAbility.createForUser(user, tree.spaceId!);
    if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    const { zipBuffer } = await this.parseMultipart(req);

    return this.fsReingestService.reingest({
      treeId,
      workspaceId: user.workspaceId,
      spaceId: tree.spaceId!,
      creatorId: user.id,
      zipBuffer,
    });
  }

  @Get(':treeId/export')
  async exportTree(
    @Param('treeId') treeId: string,
    @AuthUser() user: User,
    @Res() res: FastifyReply,
  ) {
    const tree = await this.fsTreeRepo.findById(treeId, user.workspaceId);
    if (!tree) throw new NotFoundException('File system tree not found');

    const ability = await this.spaceAbility.createForUser(user, tree.spaceId!);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    await this.uploadSyncService.syncSpacePages({
      spaceId: tree.spaceId!,
      workspaceId: user.workspaceId,
      creatorId: user.id,
    });

    const { stream, filename } = await this.fsExportService.exportTree(
      treeId,
      user.workspaceId,
    );

    res.header('Content-Type', 'application/zip');
    res.header(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(filename)}"`,
    );
    return res.send(stream);
  }

  @Get(':treeId/status')
  @HttpCode(HttpStatus.OK)
  async getTreeStatus(
    @Param('treeId') treeId: string,
    @AuthUser() user: User,
  ) {
    const tree = await this.fsTreeRepo.findById(treeId, user.workspaceId);
    if (!tree) {
      throw new NotFoundException('File system tree not found');
    }

    const ability = await this.spaceAbility.createForUser(user, tree.spaceId!);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    await this.uploadSyncService.syncSpacePages({
      spaceId: tree.spaceId!,
      workspaceId: user.workspaceId,
      creatorId: user.id,
    });
    await this.pageSyncService.syncTree(treeId, user.workspaceId);
    await this.uploadSyncService.refreshTreeMetadata(treeId, user.workspaceId);

    const syncedTree = await this.fsTreeRepo.findById(treeId, user.workspaceId);
    if (!syncedTree) {
      throw new NotFoundException('File system tree not found');
    }
    const nodes = await this.fsNodeRepo.findByTreeId(treeId, user.workspaceId);

    return {
      treeId: syncedTree.id,
      name: syncedTree.name,
      status: syncedTree.status,
      nodeCount: syncedTree.nodeCount,
      scaffoldVersion: syncedTree.scaffoldVersion ?? null,
      nodes: nodes.map((n) => ({
        id: n.id,
        name: n.name,
        nodeType: n.nodeType,
        path: n.path,
        depth: n.depth,
        status: n.status,
        errorMessage: n.errorMessage,
        docmostPageId: n.docmostPageId,
        ragDocumentId: n.ragDocumentId,
      })),
    };
  }

  @Get('space/:spaceId')
  @HttpCode(HttpStatus.OK)
  async listBySpace(
    @Param('spaceId') spaceId: string,
    @AuthUser() user: User,
  ) {
    const space = await this.spaceRepo.findById(spaceId, user.workspaceId);
    if (!space) {
      throw new NotFoundException('Space not found');
    }

    const ability = await this.spaceAbility.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    await this.uploadSyncService.syncSpacePages({
      spaceId,
      workspaceId: user.workspaceId,
      creatorId: user.id,
    });

    const trees = await this.fsTreeRepo.findBySpace(spaceId, user.workspaceId);
    return trees.map((t) => ({
      treeId: t.id,
      name: t.name,
      status: t.status,
      nodeCount: t.nodeCount,
      createdAt: t.createdAt,
    }));
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async parseMultipart(
    req: FastifyRequest,
  ): Promise<{ zipBuffer: Buffer; zipFilename: string; fields: Record<string, string> }> {
    const contentType = (req.headers['content-type'] as string | undefined) ?? '';
    if (!contentType.includes('multipart/form-data')) {
      throw new UnsupportedMediaTypeException('Content-Type must be multipart/form-data');
    }

    const maxZipBytes = this.environmentService.getFsMaxZipMb() * 1024 * 1024;
    let zipBuffer: Buffer | null = null;
    let zipFilename = 'upload.zip';
    const fields: Record<string, string> = {};
    let totalBytes = 0;

    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const filePart = part as MultipartFile;

          if (zipBuffer !== null) {
            filePart.file.resume();
            throw new BadRequestException('Only one ZIP file may be uploaded per request');
          }

          zipFilename = filePart.filename || 'upload.zip';
          const chunks: Buffer[] = [];

          for await (const chunk of filePart.file) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            totalBytes += buf.byteLength;

            if (totalBytes > maxZipBytes) {
              filePart.file.resume();
              throw new PayloadTooLargeException(
                `ZIP file exceeds the ${maxZipBytes / 1024 / 1024} MB limit`,
              );
            }

            chunks.push(buf);
          }

          if ((filePart.file as any).truncated) {
            throw new PayloadTooLargeException('ZIP file exceeded the server file-size limit');
          }

          zipBuffer = Buffer.concat(chunks);
        } else {
          const fieldPart = part as MultipartValue;
          fields[fieldPart.fieldname] = String(fieldPart.value);
        }
      }
    } catch (err) {
      if (
        err instanceof BadRequestException ||
        err instanceof PayloadTooLargeException ||
        err instanceof UnsupportedMediaTypeException
      ) {
        throw err;
      }
      this.logger.error('Multipart parse error', err);
      throw new BadRequestException('Failed to parse multipart request');
    }

    if (!zipBuffer || zipBuffer.length === 0) {
      throw new BadRequestException('No ZIP file provided');
    }

    return { zipBuffer, zipFilename, fields };
  }
}
