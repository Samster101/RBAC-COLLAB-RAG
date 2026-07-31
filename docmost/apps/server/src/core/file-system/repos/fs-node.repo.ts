import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { FsNode, InsertableFsNode, UpdatableFsNode } from '@docmost/db/types/entity.types';
import { dbOrTx } from '@docmost/db/utils';
import { NodeStatus, NodeType } from '../types/file-system.types';

@Injectable()
export class FsNodeRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  async insertMany(
    nodes: InsertableFsNode[],
    trx?: KyselyTransaction,
  ): Promise<FsNode[]> {
    if (nodes.length === 0) return [];
    return dbOrTx(this.db, trx)
      .insertInto('fsNodes')
      .values(nodes)
      .returningAll()
      .execute();
  }

  async findById(id: string, workspaceId: string): Promise<FsNode | undefined> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async findByTreeId(treeId: string, workspaceId: string): Promise<FsNode[]> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .orderBy('depth', 'asc')
      .orderBy('position', 'asc')
      .execute();
  }

  async findByTreeIdAndType(
    treeId: string,
    workspaceId: string,
    nodeType: NodeType,
  ): Promise<FsNode[]> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .where('nodeType', '=', nodeType)
      .where('deletedAt', 'is', null)
      .orderBy('depth', 'asc')
      .orderBy('position', 'asc')
      .execute();
  }

  async findFoldersByTreeId(treeId: string, workspaceId: string): Promise<FsNode[]> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .where('nodeType', '=', NodeType.FOLDER)
      .where('deletedAt', 'is', null)
      .orderBy('depth', 'asc')
      .orderBy('position', 'asc')
      .execute();
  }

  async findBySpaceId(spaceId: string, workspaceId: string): Promise<FsNode[]> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('spaceId', '=', spaceId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .orderBy('depth', 'asc')
      .orderBy('position', 'asc')
      .execute();
  }

  async findByDocmostPageIds(
    pageIds: string[],
    workspaceId: string,
  ): Promise<FsNode[]> {
    if (pageIds.length === 0) return [];
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('docmostPageId', 'in', pageIds)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .execute();
  }

  async findPdfsByTreeId(treeId: string, workspaceId: string): Promise<FsNode[]> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .where('nodeType', 'in', [NodeType.PAGE_PDF, NodeType.PDF])
      .where('deletedAt', 'is', null)
      .execute();
  }

  async findRecoverableProcessingUploads(limit = 100): Promise<FsNode[]> {
    return this.db
      .selectFrom('fsNodes')
      .selectAll()
      .where('nodeType', 'in', [NodeType.PAGE_PDF, NodeType.PDF])
      .where('status', 'in', [NodeStatus.PENDING, NodeStatus.PROCESSING])
      .where('ragDocumentId', 'is not', null)
      .where('ragJobId', 'is not', null)
      .where('deletedAt', 'is', null)
      .orderBy('updatedAt', 'asc')
      .limit(limit)
      .execute();
  }

  async update(
    id: string,
    workspaceId: string,
    values: UpdatableFsNode,
    trx?: KyselyTransaction,
  ): Promise<FsNode | undefined> {
    return dbOrTx(this.db, trx)
      .updateTable('fsNodes')
      .set({ ...values, updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .returningAll()
      .executeTakeFirst();
  }

  async softDeleteMany(
    ids: string[],
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<void> {
    if (ids.length === 0) return;
    await dbOrTx(this.db, trx)
      .updateTable('fsNodes')
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where('id', 'in', ids)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  async updateStatus(
    id: string,
    workspaceId: string,
    status: NodeStatus,
    errorMessage?: string,
  ): Promise<void> {
    await this.db
      .updateTable('fsNodes')
      .set({
        status,
        errorMessage: errorMessage ?? null,
        updatedAt: new Date(),
      })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  async countByTreeIdAndStatus(
    treeId: string,
    workspaceId: string,
    status: NodeStatus,
  ): Promise<number> {
    const result = await this.db
      .selectFrom('fsNodes')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .where('status', '=', status)
      .where('deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(result.count);
  }

  async hasAnyWithStatus(
    treeId: string,
    workspaceId: string,
    status: NodeStatus,
  ): Promise<boolean> {
    const count = await this.countByTreeIdAndStatus(treeId, workspaceId, status);
    return count > 0;
  }

  async softDeleteByTreeId(treeId: string, workspaceId: string): Promise<void> {
    await this.db
      .updateTable('fsNodes')
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }
}
