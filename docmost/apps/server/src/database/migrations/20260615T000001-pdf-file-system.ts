import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  // --- fs_trees ---
  await db.schema
    .createTable('fs_trees')
    .addColumn('id', 'uuid', (col) =>
      col.primaryKey().defaultTo(sql`gen_uuid_v7()`),
    )
    .addColumn('name', 'varchar', (col) => col.notNull())
    .addColumn('status', 'varchar', (col) => col.notNull().defaultTo('pending'))
    .addColumn('node_count', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('creator_id', 'uuid', (col) =>
      col.references('users.id').onDelete('set null'),
    )
    .addColumn('space_id', 'uuid', (col) =>
      col.references('spaces.id').onDelete('cascade'),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.references('workspaces.id').onDelete('cascade').notNull(),
    )
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('deleted_at', 'timestamptz', (col) => col)
    .execute();

  await sql`
    ALTER TABLE fs_trees
      ADD CONSTRAINT fs_trees_status_check
        CHECK (status IN ('pending', 'processing', 'ready', 'error', 'partial'))
  `.execute(db);

  await db.schema
    .createIndex('idx_fs_trees_workspace_space')
    .on('fs_trees')
    .columns(['workspace_id', 'space_id'])
    .where(sql.ref('deleted_at'), 'is', null)
    .execute();

  await db.schema
    .createIndex('idx_fs_trees_creator')
    .on('fs_trees')
    .column('creator_id')
    .execute();

  // --- fs_nodes ---
  await db.schema
    .createTable('fs_nodes')
    .addColumn('id', 'uuid', (col) =>
      col.primaryKey().defaultTo(sql`gen_uuid_v7()`),
    )
    .addColumn('tree_id', 'uuid', (col) =>
      col.references('fs_trees.id').onDelete('cascade').notNull(),
    )
    .addColumn('parent_id', 'uuid', (col) =>
      col.references('fs_nodes.id').onDelete('set null'),
    )
    .addColumn('name', 'varchar', (col) => col.notNull())
    .addColumn('original_filename', 'varchar', (col) => col)
    .addColumn('node_type', 'varchar', (col) => col.notNull())
    .addColumn('path', 'varchar', (col) => col.notNull())
    .addColumn('depth', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('position', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('status', 'varchar', (col) =>
      col.notNull().defaultTo('pending'),
    )
    .addColumn('error_message', 'text', (col) => col)
    .addColumn('storage_key', 'varchar', (col) => col)
    .addColumn('docmost_page_id', 'uuid', (col) =>
      col.references('pages.id').onDelete('set null'),
    )
    .addColumn('rag_document_id', 'varchar', (col) => col)
    .addColumn('creator_id', 'uuid', (col) =>
      col.references('users.id').onDelete('set null'),
    )
    .addColumn('space_id', 'uuid', (col) =>
      col.references('spaces.id').onDelete('cascade'),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.references('workspaces.id').onDelete('cascade').notNull(),
    )
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('deleted_at', 'timestamptz', (col) => col)
    .execute();

  await sql`
    ALTER TABLE fs_nodes
      ADD CONSTRAINT fs_nodes_node_type_check
        CHECK (node_type IN ('folder', 'page_pdf', 'pdf')),
      ADD CONSTRAINT fs_nodes_status_check
        CHECK (status IN ('pending', 'processing', 'ready', 'error')),
      ADD CONSTRAINT fs_nodes_depth_check
        CHECK (depth >= 0)
  `.execute(db);

  await db.schema
    .createIndex('idx_fs_nodes_tree_path')
    .unique()
    .on('fs_nodes')
    .columns(['tree_id', 'path'])
    .where(sql.ref('deleted_at'), 'is', null)
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_tree_id')
    .on('fs_nodes')
    .column('tree_id')
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_parent_id')
    .on('fs_nodes')
    .column('parent_id')
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_workspace_space')
    .on('fs_nodes')
    .columns(['workspace_id', 'space_id'])
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_docmost_page')
    .on('fs_nodes')
    .column('docmost_page_id')
    .where(sql.ref('docmost_page_id'), 'is not', null)
    .execute();

  await db.schema
    .createIndex('idx_fs_nodes_workspace_status')
    .on('fs_nodes')
    .columns(['workspace_id', 'status'])
    .where(sql.ref('deleted_at'), 'is', null)
    .execute();

  // --- fs_dict ---
  await db.schema
    .createTable('fs_dict')
    .addColumn('id', 'uuid', (col) =>
      col.primaryKey().defaultTo(sql`gen_uuid_v7()`),
    )
    .addColumn('tree_id', 'uuid', (col) =>
      col
        .references('fs_trees.id')
        .onDelete('cascade')
        .notNull()
        .unique(),
    )
    .addColumn('dict', 'jsonb', (col) => col.notNull())
    .addColumn('workspace_id', 'uuid', (col) =>
      col.references('workspaces.id').onDelete('cascade').notNull(),
    )
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex('idx_fs_dict_workspace')
    .on('fs_dict')
    .column('workspace_id')
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('idx_fs_dict_workspace').ifExists().execute();
  await db.schema.dropTable('fs_dict').ifExists().execute();

  await db.schema
    .dropIndex('idx_fs_nodes_workspace_status')
    .ifExists()
    .execute();
  await db.schema.dropIndex('idx_fs_nodes_docmost_page').ifExists().execute();
  await db.schema
    .dropIndex('idx_fs_nodes_workspace_space')
    .ifExists()
    .execute();
  await db.schema.dropIndex('idx_fs_nodes_parent_id').ifExists().execute();
  await db.schema.dropIndex('idx_fs_nodes_tree_id').ifExists().execute();
  await db.schema.dropIndex('idx_fs_nodes_tree_path').ifExists().execute();
  await db.schema.dropTable('fs_nodes').ifExists().execute();

  await db.schema.dropIndex('idx_fs_trees_creator').ifExists().execute();
  await db.schema
    .dropIndex('idx_fs_trees_workspace_space')
    .ifExists()
    .execute();
  await db.schema.dropTable('fs_trees').ifExists().execute();
}
