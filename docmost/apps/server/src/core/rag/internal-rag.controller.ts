import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { PageService } from '../../core/page/services/page.service';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { isUserDisabled } from '../../common/helpers';
import { timingSafeEqual } from 'node:crypto';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { SpaceRepo } from '@docmost/db/repos/space/space.repo';
import { PageAccessService } from '../page/page-access/page-access.service';
import SpaceAbilityFactory from '../casl/abilities/space-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../casl/interfaces/space-ability.type';
import { resolvePageReferenceTokens } from './page-reference.utils';

class InternalUpdateRagPageDto {
  @IsUUID()
  workspaceId: string;

  @IsUUID()
  actorUserId: string;

  @IsUUID()
  pageId: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsIn(['markdown'])
  format?: 'markdown';
}

class InternalCreateRagPageDto {
  @IsUUID()
  workspaceId: string;

  @IsUUID()
  actorUserId: string;

  @IsUUID()
  spaceId: string;

  @IsOptional()
  @IsString()
  parentPageId?: string;

  @IsString()
  title: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsIn(['markdown'])
  format?: 'markdown';

  @IsOptional()
  @IsUUID()
  sourceDocumentId?: string;
}

@Controller('internal/rag')
export class InternalRagController {
  constructor(
    private readonly environmentService: EnvironmentService,
    private readonly pageService: PageService,
    private readonly userRepo: UserRepo,
    private readonly pageRepo: PageRepo,
    private readonly spaceRepo: SpaceRepo,
    private readonly pageAccessService: PageAccessService,
    private readonly spaceAbility: SpaceAbilityFactory,
  ) {}

  @HttpCode(HttpStatus.OK)
  @Post('pages/create')
  async createPage(
    @Body() dto: InternalCreateRagPageDto,
    @Headers('x-internal-rag-token') token?: string,
  ) {
    this.validateInternalToken(token);

    const actorUser = await this.userRepo.findById(
      dto.actorUserId,
      dto.workspaceId,
    );

    if (!actorUser || isUserDisabled(actorUser)) {
      throw new NotFoundException('Upload actor was not found in the target workspace');
    }

    const space = await this.spaceRepo.findById(dto.spaceId, dto.workspaceId);
    if (!space) {
      throw new NotFoundException('Target space not found');
    }

    if (dto.parentPageId) {
      const parentPage = await this.pageRepo.findById(dto.parentPageId);
      if (
        !parentPage ||
        parentPage.deletedAt ||
        parentPage.workspaceId !== dto.workspaceId ||
        parentPage.spaceId !== dto.spaceId
      ) {
        throw new NotFoundException('Parent page not found');
      }
      await this.pageAccessService.validateCanEdit(parentPage, actorUser);
    } else {
      const ability = await this.spaceAbility.createForUser(
        actorUser,
        dto.spaceId,
      );
      if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
        throw new ForbiddenException();
      }
    }

    const referenceablePages = await this.pageRepo.findAllBySpace(
      dto.spaceId,
      dto.workspaceId,
    );
    const resolvedContent = resolvePageReferenceTokens(
      dto.content,
      referenceablePages,
    );

    const page = await this.pageService.create(
      actorUser.id,
      dto.workspaceId,
      {
        title: dto.title,
        spaceId: dto.spaceId,
        parentPageId: dto.parentPageId,
        content: resolvedContent,
        format: dto.format ?? 'markdown',
      },
    );

    return {
      id: page.id,
      slugId: page.slugId,
      title: page.title,
      spaceId: page.spaceId,
      workspaceId: page.workspaceId,
      sourceDocumentId: dto.sourceDocumentId,
    };
  }

  @HttpCode(HttpStatus.OK)
  @Post('pages/update')
  async updatePage(
    @Body() dto: InternalUpdateRagPageDto,
    @Headers('x-internal-rag-token') token?: string,
  ) {
    this.validateInternalToken(token);

    const actorUser = await this.userRepo.findById(dto.actorUserId, dto.workspaceId);
    if (!actorUser || isUserDisabled(actorUser)) {
      throw new NotFoundException('Upload actor was not found in the target workspace');
    }

    const page = await this.pageRepo.findById(dto.pageId);
    if (!page || page.deletedAt || page.workspaceId !== dto.workspaceId) {
      throw new NotFoundException('Page not found');
    }

    await this.pageAccessService.validateCanEdit(page, actorUser);

    const referenceablePages = await this.pageRepo.findAllBySpace(
      page.spaceId,
      dto.workspaceId,
    );
    const resolvedContent = resolvePageReferenceTokens(
      dto.content,
      referenceablePages,
    );

    await this.pageService.updatePageContent(
      dto.pageId,
      resolvedContent,
      'replace',
      dto.format ?? 'markdown',
      actorUser,
    );

    if (dto.title) {
      await this.pageRepo.updatePage({ title: dto.title, workspaceId: dto.workspaceId }, dto.pageId);
    }

    return { id: dto.pageId, updated: true };
  }

  private validateInternalToken(token?: string) {
    const expected = this.environmentService.getRagInternalToken();
    if (!expected) {
      throw new BadRequestException('RAG_INTERNAL_TOKEN is not configured');
    }

    if (!token || !this.isTokenEqual(token, expected)) {
      throw new UnauthorizedException('Invalid internal RAG token');
    }
  }

  private isTokenEqual(actual: string, expected: string): boolean {
    const actualBuffer = Buffer.from(actual);
    const expectedBuffer = Buffer.from(expected);

    if (actualBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(actualBuffer, expectedBuffer);
  }
}
