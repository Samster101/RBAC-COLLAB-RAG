import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('fs_nodes')
    .addColumn('rag_job_id', 'varchar', (col) => col)
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_rag_job_id')
    .on('fs_nodes')
    .column('rag_job_id')
    .where(sql.ref('deleted_at'), 'is', null)
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('idx_fs_nodes_rag_job_id').execute();
  await db.schema.alterTable('fs_nodes').dropColumn('rag_job_id').execute();
}
