import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE fs_nodes
      DROP CONSTRAINT IF EXISTS fs_nodes_node_type_check,
      ADD CONSTRAINT fs_nodes_node_type_check
        CHECK (node_type IN ('folder', 'page_pdf', 'pdf', 'page'))
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE fs_nodes
      DROP CONSTRAINT IF EXISTS fs_nodes_node_type_check,
      ADD CONSTRAINT fs_nodes_node_type_check
        CHECK (node_type IN ('folder', 'page_pdf', 'pdf'))
  `.execute(db);
}
