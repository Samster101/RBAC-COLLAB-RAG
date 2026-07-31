import {
  FileMigrationProvider,
  Kysely,
  Migration,
  MigrationProvider,
} from 'kysely';
import * as path from 'path';
import { promises as fs } from 'fs';

const noopMigration: Migration = {
  async up(): Promise<void> {},
  async down(): Promise<void> {},
};

export class CompatibilityMigrationProvider implements MigrationProvider {
  constructor(
    private readonly provider: MigrationProvider,
    private readonly executedMigrationNames: Set<string>,
  ) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const migrations = await this.provider.getMigrations();

    for (const name of this.executedMigrationNames) {
      if (!migrations[name]) {
        migrations[name] = noopMigration;
      }
    }

    return migrations;
  }
}

export function createFileMigrationProvider(
  migrationFolder: string,
): FileMigrationProvider {
  return new FileMigrationProvider({
    fs,
    path,
    migrationFolder,
  });
}

export async function getExecutedMigrationNames(
  db: Kysely<any>,
): Promise<Set<string>> {
  try {
    const rows = await db
      .selectFrom('kysely_migration')
      .select('name')
      .execute();

    return new Set(rows.map((row) => row.name as string));
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      err.code === '42P01'
    ) {
      return new Set();
    }

    throw err;
  }
}
