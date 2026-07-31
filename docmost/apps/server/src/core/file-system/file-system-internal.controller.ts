import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { IsOptional, IsUUID } from 'class-validator';
import { timingSafeEqual } from 'node:crypto';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { FsNodeRepo } from './repos/fs-node.repo';
import { FileSystemPageSyncService } from './services/file-system-page-sync.service';
import { FileSystemUploadSyncService } from './services/file-system-upload-sync.service';

class LinkPageDto {
  @IsUUID()
  nodeId: string;

  @IsUUID()
  workspaceId: string;

  @IsUUID()
  docmostPageId: string;
}

class CompleteNodeDto {
  @IsUUID()
  nodeId: string;

  @IsUUID()
  workspaceId: string;

  @IsOptional()
  documentId?: string;

  @IsOptional()
  @IsUUID()
  docmostPageId?: string;
}

class FailNodeDto {
  @IsUUID()
  nodeId: string;

  @IsUUID()
  workspaceId: string;

  errorMessage: string;
}

@Controller('internal/fs')
export class FileSystemInternalController {
  constructor(
    private readonly environmentService: EnvironmentService,
    private readonly fsNodeRepo: FsNodeRepo,
    private readonly pageSyncService: FileSystemPageSyncService,
    private readonly uploadSyncService: FileSystemUploadSyncService,
  ) {}

  @HttpCode(HttpStatus.OK)
  @Post('nodes/link-page')
  async linkPage(
    @Body() dto: LinkPageDto,
    @Headers('x-internal-rag-token') token?: string,
  ) {
    this.validateInternalToken(token);
    await this.fsNodeRepo.update(dto.nodeId, dto.workspaceId, {
      docmostPageId: dto.docmostPageId,
    });
    await this.pageSyncService.syncSiblingPositionsForNode(dto.nodeId, dto.workspaceId);
    return { ok: true };
  }

  @HttpCode(HttpStatus.OK)
  @Post('nodes/complete')
  async completeNode(
    @Body() dto: CompleteNodeDto,
    @Headers('x-internal-rag-token') token?: string,
  ) {
    this.validateInternalToken(token);
    await this.uploadSyncService.markNodeReady({
      nodeId: dto.nodeId,
      workspaceId: dto.workspaceId,
      documentId: dto.documentId,
      docmostPageId: dto.docmostPageId,
    });
    return { ok: true };
  }

  @HttpCode(HttpStatus.OK)
  @Post('nodes/fail')
  async failNode(
    @Body() dto: FailNodeDto,
    @Headers('x-internal-rag-token') token?: string,
  ) {
    this.validateInternalToken(token);
    await this.uploadSyncService.discardNode({
      nodeId: dto.nodeId,
      workspaceId: dto.workspaceId,
    });
    return { ok: true };
  }

  private validateInternalToken(token?: string): void {
    const expected = this.environmentService.getRagInternalToken();
    if (!expected) {
      throw new BadRequestException('RAG_INTERNAL_TOKEN is not configured');
    }
    if (!token || !this.isTokenEqual(token, expected)) {
      throw new UnauthorizedException('Invalid internal RAG token');
    }
  }

  private isTokenEqual(actual: string, expected: string): boolean {
    const a = Buffer.from(actual);
    const e = Buffer.from(expected);
    if (a.length !== e.length) return false;
    return timingSafeEqual(a, e);
  }
}
