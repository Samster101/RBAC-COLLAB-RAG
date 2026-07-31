import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('fs_nodes')
    .addColumn('order_number', 'integer', (col) => col)
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_tree_order')
    .on('fs_nodes')
    .columns(['tree_id', 'parent_id', 'order_number'])
    .where(sql.ref('deleted_at'), 'is', null)
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('idx_fs_nodes_tree_order').ifExists().execute();
  await db.schema.alterTable('fs_nodes').dropColumn('order_number').execute();
}
