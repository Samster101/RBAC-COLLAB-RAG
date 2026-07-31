import { Kysely } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('fs_trees')
    .addColumn('scaffold_version', 'varchar(36)', (col) => col)
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('fs_trees').dropColumn('scaffold_version').execute();
}
