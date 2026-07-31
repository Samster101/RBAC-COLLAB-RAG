import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { AiChatRepo } from './ai-chat.repo';
import { RagService } from '../rag/rag.service';
import { AiChat, AiChatMessage, User } from '@docmost/db/types/entity.types';
import { SendMessageDto } from './dto/ai-chat.dto';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { jsonToMarkdown } from '../../collaboration/collaboration.util';
import { RagCitationSource } from '../rag/rag.service';

const MAX_TITLE_LENGTH = 60;

@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);

  constructor(
    private readonly aiChatRepo: AiChatRepo,
    private readonly ragService: RagService,
    private readonly pageRepo: PageRepo,
    private readonly spaceMemberRepo: SpaceMemberRepo,
  ) {}

  private sseEvent(res: FastifyReply, data: Record<string, unknown>): void {
    res.raw.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  async createChat(user: User): Promise<AiChat> {
    return this.aiChatRepo.createChat({
      workspaceId: user.workspaceId,
      creatorId: user.id,
    });
  }

  async listChats(
    user: User,
    limit: number,
    cursor?: string,
  ): Promise<{ items: AiChat[]; nextCursor: string | null }> {
    return this.aiChatRepo.listChats({
      workspaceId: user.workspaceId,
      creatorId: user.id,
      limit,
      cursor,
    });
  }

  async getChatInfo(
    chatId: string,
    user: User,
  ): Promise<{ chat: AiChat; messages: AiChatMessage[] }> {
    const chat = await this.aiChatRepo.findChatById(chatId, user.workspaceId);
    if (!chat) throw new NotFoundException('Chat not found');
    if (chat.creatorId !== user.id)
      throw new NotFoundException('Chat not found');

    const messages = await this.aiChatRepo.listMessages(
      chatId,
      user.workspaceId,
    );
    return { chat, messages };
  }

  async deleteChat(chatId: string, user: User): Promise<void> {
    const chat = await this.aiChatRepo.findChatById(chatId, user.workspaceId);
    if (!chat || chat.creatorId !== user.id)
      throw new NotFoundException('Chat not found');
    await this.aiChatRepo.softDeleteChat(chatId, user.workspaceId);
  }

  async updateChatTitle(
    chatId: string,
    title: string,
    user: User,
  ): Promise<void> {
    const chat = await this.aiChatRepo.findChatById(chatId, user.workspaceId);
    if (!chat || chat.creatorId !== user.id)
      throw new NotFoundException('Chat not found');
    await this.aiChatRepo.updateChat(chatId, user.workspaceId, { title });
  }

  async searchChats(query: string, user: User): Promise<AiChat[]> {
    if (!query?.trim()) return [];
    return this.aiChatRepo.searchChats({
      workspaceId: user.workspaceId,
      creatorId: user.id,
      query,
    });
  }

  async sendMessage(
    dto: SendMessageDto,
    user: User,
    res: FastifyReply,
  ): Promise<void> {
    if (!this.ragService.isConfigured()) {
      throw new ServiceUnavailableException(
        'RAG service is not configured. Set RAG_SERVICE_URL.',
      );
    }

    res.raw.setHeader('Content-Type', 'text/event-stream');
    res.raw.setHeader('Cache-Control', 'no-cache');
    res.raw.setHeader('Connection', 'keep-alive');
    res.raw.setHeader('X-Accel-Buffering', 'no');

    let chatId = dto.chatId;
    let chat: AiChat | undefined;
    let isNewChat = false;

    try {
      if (!chatId) {
        const newChat = await this.aiChatRepo.createChat({
          workspaceId: user.workspaceId,
          creatorId: user.id,
        });
        chatId = newChat.id;
        isNewChat = true;
        chat = newChat;
        this.sseEvent(res, { type: 'chat_created', chatId });
      } else {
        chat = await this.aiChatRepo.findChatById(chatId, user.workspaceId);
        if (!chat || chat.creatorId !== user.id) {
          this.sseEvent(res, {
            type: 'error',
            message: 'Chat not found',
            retryable: false,
          });
          res.raw.end();
          return;
        }
      }

      // Load prior messages for conversation context
      const priorMessages = isNewChat
        ? []
        : await this.aiChatRepo.listMessages(chatId, user.workspaceId);
      const history = priorMessages
        .slice(-20)
        .map((m) => ({ role: m.role as string, content: m.content as string }));

      // Persist user message
      await this.aiChatRepo.insertMessage({
        chatId,
        workspaceId: user.workspaceId,
        userId: user.id,
        role: 'user',
        content: dto.content,
        metadata: this.buildUserMessageMetadata(dto) as any,
      });

      // Resolve spaces this user can access — used to scope RAG retrieval and page context
      const spaceIds = await this.spaceMemberRepo.getUserSpaceIds(user.id);

      // Build augmented message (injects @mentioned page content inline)
      const userMessage = await this.buildAugmentedMessage(
        dto,
        user.workspaceId,
        spaceIds,
      );
      const messages = [
        ...history,
        { role: 'user' as const, content: userMessage },
      ];

      // Stream RAG completion
      let fullResponse = '';
      let citationSources: RagCitationSource[] = [];
      await this.ragService.streamChat({
        messages,
        workspaceId: user.workspaceId,
        spaceIds,
        onSources: (sources) => {
          citationSources = sources;
          this.sseEvent(res, { type: 'sources', sources });
        },
        onChunk: (delta) => {
          fullResponse += delta;
          this.sseEvent(res, { type: 'content', text: delta });
        },
      });

      // Persist assistant reply
      const assistantMsg = await this.aiChatRepo.insertMessage({
        chatId,
        workspaceId: user.workspaceId,
        role: 'assistant',
        content: fullResponse,
        metadata: this.buildAssistantMessageMetadata(
          fullResponse,
          citationSources,
        ) as any,
      });

      if (isNewChat || !chat.title) {
        const autoTitle = dto.content.trim().slice(0, MAX_TITLE_LENGTH);
        await this.aiChatRepo.updateChat(chatId, user.workspaceId, {
          title: autoTitle,
        });
      }

      this.sseEvent(res, { type: 'done', messageId: assistantMsg.id });
      res.raw.write('data: [DONE]\n\n');
    } catch (err) {
      this.logger.error('AI chat stream error', err);
      this.sseEvent(res, {
        type: 'error',
        message: (err as Error)?.message || 'An unexpected error occurred',
        retryable: false,
      });
    } finally {
      res.raw.end();
    }
  }

  private async buildAugmentedMessage(
    dto: SendMessageDto,
    workspaceId: string,
    spaceIds: string[],
  ): Promise<string> {
    const pageIds = [
      ...(dto.contextPageId ? [dto.contextPageId] : []),
      ...(dto.mentionedPageIds ?? []),
    ];

    if (!pageIds.length) return dto.content;

    const sections: string[] = [];
    for (const pageId of pageIds) {
      try {
        const page = await this.pageRepo.findById(pageId, {
          includeContent: true,
          includeTextContent: true,
        });
        if (!page || page.workspaceId !== workspaceId) continue;
        if (!spaceIds.includes(page.spaceId)) continue;

        let md = '';
        if (page.title) md += `# ${page.title}\n\n`;
        if (page.content) {
          try {
            md += jsonToMarkdown(page.content);
          } catch {
            md += page.textContent ?? '';
          }
        }
        if (md.trim()) sections.push(md.trim());
      } catch (err) {
        this.logger.warn(
          `Failed to load page ${pageId} for context: ${(err as Error)?.message}`,
        );
      }
    }

    if (!sections.length) return dto.content;

    return [
      'Use the following wiki page content as source context when answering.',
      "If the user's request conflicts with this context, prefer the wiki content.",
      '',
      sections.join('\n\n---\n\n'),
      '',
      `User question: ${dto.content}`,
    ].join('\n');
  }

  private buildUserMessageMetadata(
    dto: SendMessageDto,
  ): Record<string, unknown> | null {
    const meta: Record<string, unknown> = {};
    if (dto.mentionedPageIds?.length)
      meta.mentionedPageIds = dto.mentionedPageIds;
    if (dto.contextPageId) meta.contextPageId = dto.contextPageId;
    if (dto.attachmentIds?.length) meta.attachmentIds = dto.attachmentIds;
    return Object.keys(meta).length ? meta : null;
  }

  private buildAssistantMessageMetadata(
    content: string,
    sources: RagCitationSource[],
  ): Record<string, unknown> | null {
    if (!sources.length) return null;

    const sourceIds = new Set(sources.map((source) => source.sourceId));
    const citedSourceIds = Array.from(
      new Set(
        Array.from(content.matchAll(/\[S(\d+)\]/g))
          .map((match) => `S${match[1]}`)
          .filter((sourceId) => sourceIds.has(sourceId)),
      ),
    );

    return { sources, citedSourceIds };
  }
}
