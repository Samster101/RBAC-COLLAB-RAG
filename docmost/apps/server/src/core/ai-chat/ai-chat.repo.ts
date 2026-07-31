import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import {
  AiChat,
  AiChatMessage,
  InsertableAiChat,
  InsertableAiChatMessage,
  UpdatableAiChat,
} from '@docmost/db/types/entity.types';
import { sql } from 'kysely';

@Injectable()
export class AiChatRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  private chatFields = [
    'id',
    'workspaceId',
    'creatorId',
    'title',
    'createdAt',
    'updatedAt',
    'deletedAt',
  ] as const;

  private messageFields = [
    'id',
    'chatId',
    'workspaceId',
    'userId',
    'role',
    'content',
    'toolCalls',
    'metadata',
    'createdAt',
  ] as const;

  async createChat(data: InsertableAiChat): Promise<AiChat> {
    return this.db
      .insertInto('aiChats')
      .values(data)
      .returning(this.chatFields)
      .executeTakeFirstOrThrow();
  }

  async findChatById(
    chatId: string,
    workspaceId: string,
  ): Promise<AiChat | undefined> {
    return this.db
      .selectFrom('aiChats')
      .select(this.chatFields)
      .where('id', '=', chatId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async listChats(opts: {
    workspaceId: string;
    creatorId: string;
    limit: number;
    cursor?: string;
  }): Promise<{ items: AiChat[]; nextCursor: string | null }> {
    let query = this.db
      .selectFrom('aiChats')
      .select(this.chatFields)
      .where('workspaceId', '=', opts.workspaceId)
      .where('creatorId', '=', opts.creatorId)
      .where('deletedAt', 'is', null)
      .orderBy('updatedAt', 'desc')
      .orderBy('id', 'desc')
      .limit(opts.limit + 1);

    if (opts.cursor) {
      const [ts, id] = opts.cursor.split('_');
      query = query.where((eb) =>
        eb.or([
          eb('updatedAt', '<', new Date(ts)),
          eb.and([eb('updatedAt', '=', new Date(ts)), eb('id', '<', id)]),
        ]),
      );
    }

    const rows = await query.execute();
    const hasMore = rows.length > opts.limit;
    const items = hasMore ? rows.slice(0, opts.limit) : rows;

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = `${new Date(last.updatedAt).toISOString()}_${last.id}`;
    }

    return { items, nextCursor };
  }

  async updateChat(
    chatId: string,
    workspaceId: string,
    data: UpdatableAiChat,
  ): Promise<void> {
    await this.db
      .updateTable('aiChats')
      .set({ ...data, updatedAt: new Date() })
      .where('id', '=', chatId)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  async softDeleteChat(chatId: string, workspaceId: string): Promise<void> {
    await this.db
      .updateTable('aiChats')
      .set({ deletedAt: new Date() })
      .where('id', '=', chatId)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  async searchChats(opts: {
    workspaceId: string;
    creatorId: string;
    query: string;
    limit?: number;
  }): Promise<AiChat[]> {
    const tsQuery = opts.query
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => `${w}:*`)
      .join(' & ');

    if (!tsQuery) return [];

    return this.db
      .selectFrom('aiChats as c')
      .innerJoin('aiChatMessages as m', 'm.chatId', 'c.id')
      .select([
        'c.id',
        'c.workspaceId',
        'c.creatorId',
        'c.title',
        'c.createdAt',
        'c.updatedAt',
        'c.deletedAt',
      ])
      .where('c.workspaceId', '=', opts.workspaceId)
      .where('c.creatorId', '=', opts.creatorId)
      .where('c.deletedAt', 'is', null)
      .where(
        sql<boolean>`m.tsv @@ to_tsquery('english', ${tsQuery})`,
      )
      .groupBy('c.id')
      .orderBy('c.updatedAt', 'desc')
      .limit(opts.limit ?? 20)
      .execute();
  }

  async insertMessage(data: InsertableAiChatMessage): Promise<AiChatMessage> {
    return this.db
      .insertInto('aiChatMessages')
      .values(data)
      .returning(this.messageFields)
      .executeTakeFirstOrThrow() as Promise<AiChatMessage>;
  }

  async listMessages(
    chatId: string,
    workspaceId: string,
  ): Promise<AiChatMessage[]> {
    return this.db
      .selectFrom('aiChatMessages')
      .select(this.messageFields)
      .where('chatId', '=', chatId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .orderBy('createdAt', 'asc')
      .execute() as Promise<AiChatMessage[]>;
  }
}
