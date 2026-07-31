import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { AiChatService } from './ai-chat.service';
import { PageSyncService } from './page-sync.service';
import { RagService } from '../rag/rag.service';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { User } from '@docmost/db/types/entity.types';
import {
  ChatIdDto,
  CreateChatDto,
  ListChatsDto,
  SearchChatsDto,
  SendMessageDto,
  UpdateChatTitleDto,
} from './dto/ai-chat.dto';
import { Throttle } from '@nestjs/throttler';
import { AI_CHAT_THROTTLER } from '../../integrations/throttle/throttler-names';

@UseGuards(JwtAuthGuard)
@Controller('ai/chats')
export class AiChatController {
  constructor(
    private readonly aiChatService: AiChatService,
    private readonly pageSyncService: PageSyncService,
    private readonly ragService: RagService,
  ) {}

  @Post('create')
  @HttpCode(HttpStatus.OK)
  async createChat(@AuthUser() user: User) {
    return this.aiChatService.createChat(user);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  async listChats(@AuthUser() user: User, @Body() dto: ListChatsDto) {
    const { items, nextCursor } = await this.aiChatService.listChats(
      user,
      dto.limit,
      dto.cursor,
    );
    return {
      items,
      meta: {
        hasNextPage: nextCursor !== null,
        hasPrevPage: false,
        nextCursor,
        prevCursor: null,
        limit: dto.limit ?? 30,
      },
    };
  }

  @Post('info')
  @HttpCode(HttpStatus.OK)
  async getChatInfo(@AuthUser() user: User, @Body() dto: ChatIdDto) {
    return this.aiChatService.getChatInfo(dto.chatId, user);
  }

  @Post('delete')
  @HttpCode(HttpStatus.OK)
  async deleteChat(@AuthUser() user: User, @Body() dto: ChatIdDto) {
    await this.aiChatService.deleteChat(dto.chatId, user);
    return { message: 'Chat deleted' };
  }

  @Post('update')
  @HttpCode(HttpStatus.OK)
  async updateChatTitle(@AuthUser() user: User, @Body() dto: UpdateChatTitleDto) {
    await this.aiChatService.updateChatTitle(dto.chatId, dto.title, user);
    return { message: 'Chat updated' };
  }

  @Post('search')
  @HttpCode(HttpStatus.OK)
  async searchChats(@AuthUser() user: User, @Body() dto: SearchChatsDto) {
    return this.aiChatService.searchChats(dto.query, user);
  }

  @Post('send')
  @HttpCode(HttpStatus.OK)
  @Throttle({ [AI_CHAT_THROTTLER]: { limit: 25, ttl: 60_000 } })
  async sendMessage(
    @AuthUser() user: User,
    @Body() dto: SendMessageDto,
    @Res() res: FastifyReply,
  ) {
    await this.aiChatService.sendMessage(dto, user, res);
  }

  @Post('rag/sync')
  @HttpCode(HttpStatus.OK)
  async syncPagesToRag(@AuthUser() user: User) {
    await this.pageSyncService.syncWorkspacePages(user.workspaceId);
    return { message: 'Page sync initiated' };
  }

  @Post('rag/health')
  @HttpCode(HttpStatus.OK)
  async getRagHealth() {
    return this.ragService.getHealth();
  }
}
