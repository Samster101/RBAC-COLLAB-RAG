import * as path from 'path';
import { Kysely, Migrator } from 'kysely';
import { run } from 'kysely-migration-cli';
import * as dotenv from 'dotenv';
import { envPath, normalizePostgresUrl } from '../common/helpers';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres from 'postgres';
import {
  CompatibilityMigrationProvider,
  createFileMigrationProvider,
  getExecutedMigrationNames,
} from './compatibility-migration.provider';

dotenv.config({ path: envPath });

const migrationFolder = path.join(__dirname, './migrations');

const db = new Kysely<any>({
  dialect: new PostgresJSDialect({
    postgres: postgres(normalizePostgresUrl(process.env.DATABASE_URL)),
  }),
});

async function main() {
  const executedMigrationNames = await getExecutedMigrationNames(db);
  const migrator = new Migrator({
    db,
    provider: new CompatibilityMigrationProvider(
      createFileMigrationProvider(migrationFolder),
      executedMigrationNames,
    ),
    allowUnorderedMigrations: true,
  });

  run(db, migrator, migrationFolder);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
