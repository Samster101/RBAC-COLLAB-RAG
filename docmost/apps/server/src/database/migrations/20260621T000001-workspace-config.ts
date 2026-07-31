import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('workspace_config')
    .addColumn('id', 'uuid', (col) =>
      col.primaryKey().defaultTo(sql`gen_uuid_v7()`),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.notNull().references('workspaces.id').onDelete('cascade'),
    )
    .addColumn('key', 'varchar(128)', (col) => col.notNull())
    .addColumn('encrypted_value', 'bytea', (col) => col.notNull())
    .addColumn('initialization_vector', 'bytea', (col) => col.notNull())
    .addColumn('auth_tag', 'bytea', (col) => col.notNull())
    .addColumn('encryption_key_version', 'integer', (col) =>
      col.notNull().defaultTo(1),
    )
    .addColumn('version', 'integer', (col) => col.notNull().defaultTo(1))
    .addColumn('updated_by_id', 'uuid', (col) =>
      col.references('users.id').onDelete('set null'),
    )
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint('workspace_config_workspace_key_unique', [
      'workspace_id',
      'key',
    ])
    .execute();

  await db.schema
    .createIndex('idx_workspace_config_workspace_id')
    .on('workspace_config')
    .column('workspace_id')
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('workspace_config').execute();
}
