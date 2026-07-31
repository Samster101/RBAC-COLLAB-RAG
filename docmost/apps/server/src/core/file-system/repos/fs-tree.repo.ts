import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { FsTree, FsNode, InsertableFsTree, UpdatableFsTree } from '@docmost/db/types/entity.types';
import { dbOrTx } from '@docmost/db/utils';

@Injectable()
export class FsTreeRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  async insert(
    values: InsertableFsTree,
    trx?: KyselyTransaction,
  ): Promise<FsTree> {
    return dbOrTx(this.db, trx)
      .insertInto('fsTrees')
      .values(values)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async findById(id: string, workspaceId: string): Promise<FsTree | undefined> {
    return this.db
      .selectFrom('fsTrees')
      .selectAll()
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async findBySpace(
    spaceId: string,
    workspaceId: string,
  ): Promise<FsTree[]> {
    return this.db
      .selectFrom('fsTrees')
      .selectAll()
      .where('spaceId', '=', spaceId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .orderBy('createdAt', 'desc')
      .execute();
  }

  async findBySpaceAndName(
    spaceId: string,
    workspaceId: string,
    name: string,
  ): Promise<FsTree | undefined> {
    return this.db
      .selectFrom('fsTrees')
      .selectAll()
      .where('spaceId', '=', spaceId)
      .where('workspaceId', '=', workspaceId)
      .where('name', '=', name)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async update(
    id: string,
    workspaceId: string,
    values: UpdatableFsTree,
  ): Promise<FsTree | undefined> {
    return this.db
      .updateTable('fsTrees')
      .set({ ...values, updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .returningAll()
      .executeTakeFirst();
  }

  async incrementNodeCount(id: string, workspaceId: string, by: number): Promise<void> {
    await this.db
      .updateTable('fsTrees')
      .set((eb) => ({ nodeCount: eb('nodeCount', '+', by), updatedAt: new Date() }))
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  /**
   * Atomically derive and write the correct tree status from node statuses.
   * A single UPDATE … CASE avoids the TOCTOU race that arises when two
   * parallel processor jobs both read-then-write the status concurrently.
   */
  async reconcileStatus(id: string, workspaceId: string): Promise<void> {
    await sql`
      UPDATE fs_trees
      SET status = CASE
        WHEN EXISTS (
          SELECT 1 FROM fs_nodes
          WHERE tree_id = ${sql.lit(id)}
            AND status IN ('pending', 'processing')
            AND deleted_at IS NULL
        ) THEN 'processing'
        WHEN EXISTS (
          SELECT 1 FROM fs_nodes
          WHERE tree_id = ${sql.lit(id)}
            AND status = 'error'
            AND deleted_at IS NULL
        ) THEN 'partial'
        ELSE 'ready'
      END,
      updated_at = now()
      WHERE id = ${sql.lit(id)}
        AND workspace_id = ${sql.lit(workspaceId)}
    `.execute(this.db);
  }

  async findByContentHash(
    contentHash: string,
    spaceId: string,
    workspaceId: string,
  ): Promise<FsTree | undefined> {
    return this.db
      .selectFrom('fsTrees')
      .selectAll()
      .where('contentHash', '=', contentHash)
      .where('spaceId', '=', spaceId)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async softDelete(id: string, workspaceId: string): Promise<void> {
    await this.db
      .updateTable('fsTrees')
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  /**
   * Atomically soft-deletes the tree only if it hasn't already been deleted.
   * Returns true when this call claimed the deletion (proceed with rollback),
   * false if another process beat us to it (skip rollback to avoid duplication).
   */
  async softDeleteIfExists(id: string, workspaceId: string): Promise<boolean> {
    const result = await this.db
      .updateTable('fsTrees')
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .returning('id' as any)
      .executeTakeFirst();
    return !!result;
  }

  async findByScaffoldVersion(
    scaffoldVersion: string,
    workspaceId: string,
  ): Promise<FsTree | undefined> {
    return this.db
      .selectFrom('fsTrees')
      .selectAll()
      .where('scaffoldVersion', '=', scaffoldVersion)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  /**
   * Recomputes a deterministic fingerprint of all live FsNodes for the tree.
   * If the fingerprint differs from the stored contentHash (or scaffoldVersion
   * is null), assigns a new random UUID as scaffoldVersion and persists the new
   * fingerprint as contentHash.  No-ops when the structure is unchanged.
   *
   * Call this after any write that may alter the FsNode tree:
   *   - new PDF ingested (processor)
   *   - reingest applies changes
   *   - FsNode-backed page renamed / deleted / restored in Docmost
   */
  async reconcileScaffoldVersion(id: string, workspaceId: string): Promise<void> {
    const nodes = await this.db
      .selectFrom('fsNodes')
      .select(['path', 'name', 'nodeType', 'orderNumber'])
      .where('treeId', '=', id)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .orderBy('path', 'asc')
      .execute();

    const fingerprint = this.fingerprintNodes(nodes as Pick<FsNode, 'path' | 'name' | 'nodeType' | 'orderNumber'>[]);

    const tree = await this.db
      .selectFrom('fsTrees')
      .select(['contentHash', 'scaffoldVersion'])
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst();

    if (!tree) return;

    if (tree.contentHash === fingerprint && tree.scaffoldVersion) return;

    await this.db
      .updateTable('fsTrees')
      .set({ contentHash: fingerprint, scaffoldVersion: randomUUID(), updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  private fingerprintNodes(
    nodes: Pick<FsNode, 'path' | 'name' | 'nodeType' | 'orderNumber'>[],
  ): string {
    // Stable sort by path (already sorted by DB query) then produce a
    // deterministic string and SHA-256 it so the stored value is a fixed length.
    const canonical = nodes
      .map((n) => `${n.path}|${n.name}|${n.nodeType}|${n.orderNumber ?? ''}`)
      .join('\n');
    return createHash('sha256').update(canonical).digest('hex');
  }
}
