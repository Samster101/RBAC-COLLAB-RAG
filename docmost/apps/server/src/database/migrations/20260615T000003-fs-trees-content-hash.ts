import { Kysely } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('fs_trees')
    .addColumn('content_hash', 'varchar(64)', (col) => col)
    .execute();

  await db.schema
    .createIndex('idx_fs_trees_space_hash')
    .on('fs_trees')
    .columns(['space_id', 'workspace_id', 'content_hash'])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('idx_fs_trees_space_hash').ifExists().execute();
  await db.schema.alterTable('fs_trees').dropColumn('content_hash').execute();
}
