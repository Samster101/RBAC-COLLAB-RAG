import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { FsDictionary } from '@docmost/db/types/entity.types';
import { dbOrTx } from '@docmost/db/utils';
import { sql } from 'kysely';

@Injectable()
export class FsDictRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  async upsert(
    treeId: string,
    workspaceId: string,
    dict: Record<string, unknown>,
    trx?: KyselyTransaction,
  ): Promise<FsDictionary> {
    return dbOrTx(this.db, trx)
      .insertInto('fsDict')
      .values({ treeId, workspaceId, dict: JSON.stringify(dict) })
      .onConflict((oc) =>
        oc.column('treeId').doUpdateSet({
          dict: sql`excluded.dict`,
          updatedAt: new Date(),
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async findByTreeId(
    treeId: string,
    workspaceId: string,
  ): Promise<FsDictionary | undefined> {
    return this.db
      .selectFrom('fsDict')
      .selectAll()
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst();
  }

  async deleteByTreeId(treeId: string, workspaceId: string): Promise<void> {
    await this.db
      .deleteFrom('fsDict')
      .where('treeId', '=', treeId)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }
}
