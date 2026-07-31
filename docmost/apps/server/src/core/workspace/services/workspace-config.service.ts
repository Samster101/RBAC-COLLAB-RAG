import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectKysely } from 'nestjs-kysely';
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'crypto';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import {
  WORKSPACE_CONFIG_BY_KEY,
  WORKSPACE_CONFIG_CATALOG,
  WorkspaceConfigDefinition,
} from '../workspace-config.catalog';
import {
  DeleteWorkspaceConfigDto,
  UpdateWorkspaceConfigDto,
} from '../dto/workspace-config.dto';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../../integrations/audit/audit.service';
import { AuditEvent, AuditResource } from '../../../common/events/audit-events';

const ENCRYPTION_KEY_VERSION = 1;
const ALGORITHM = 'aes-256-gcm';

export type WorkspaceConfigItem = WorkspaceConfigDefinition & {
  configured: boolean;
  source: 'workspace' | 'environment' | 'none';
  version: number;
  updatedAt: Date | null;
};

@Injectable()
export class WorkspaceConfigService {
  private readonly encryptionKey: Buffer;

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly configService: ConfigService,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
  ) {
    const appSecret = this.configService.get<string>('APP_SECRET');
    if (!appSecret) {
      throw new Error(
        'APP_SECRET is required to encrypt workspace configuration',
      );
    }
    this.encryptionKey = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(appSecret, 'utf8'),
        Buffer.from('docmost-workspace-config', 'utf8'),
        Buffer.from(`encryption-key-v${ENCRYPTION_KEY_VERSION}`, 'utf8'),
        32,
      ),
    );
  }

  async list(workspaceId: string): Promise<{ items: WorkspaceConfigItem[] }> {
    const rows = await this.db
      .selectFrom('workspaceConfig')
      .select(['key', 'version', 'updatedAt'])
      .where('workspaceId', '=', workspaceId)
      .execute();
    const rowsByKey = new Map(rows.map((row) => [row.key, row]));

    return {
      items: WORKSPACE_CONFIG_CATALOG.map((definition) => {
        const row = rowsByKey.get(definition.key);
        const environmentConfigured = this.hasEnvironmentValue(definition.key);
        return {
          ...definition,
          configured: Boolean(row || environmentConfigured),
          source: row
            ? 'workspace'
            : environmentConfigured
              ? 'environment'
              : 'none',
          version: row?.version ?? 0,
          updatedAt: row?.updatedAt ?? null,
        };
      }),
    };
  }

  async update(
    workspaceId: string,
    userId: string,
    dto: UpdateWorkspaceConfigDto,
  ): Promise<WorkspaceConfigItem> {
    const definition = this.getDefinition(dto.key);
    const value = this.validateValue(definition, dto.value);
    const encrypted = this.encrypt(workspaceId, dto.key, value);
    const now = new Date();

    let saved: { version: number; updatedAt: Date } | undefined;
    if (dto.expectedVersion === 0) {
      saved = await this.db
        .insertInto('workspaceConfig')
        .values({
          workspaceId,
          key: dto.key,
          encryptedValue: encrypted.encryptedValue,
          initializationVector: encrypted.initializationVector,
          authTag: encrypted.authTag,
          encryptionKeyVersion: ENCRYPTION_KEY_VERSION,
          version: 1,
          updatedById: userId,
          updatedAt: now,
        })
        .onConflict((oc) => oc.columns(['workspaceId', 'key']).doNothing())
        .returning(['version', 'updatedAt'])
        .executeTakeFirst();
    } else {
      saved = await this.db
        .updateTable('workspaceConfig')
        .set({
          encryptedValue: encrypted.encryptedValue,
          initializationVector: encrypted.initializationVector,
          authTag: encrypted.authTag,
          encryptionKeyVersion: ENCRYPTION_KEY_VERSION,
          version: sql`version + 1`,
          updatedById: userId,
          updatedAt: now,
        })
        .where('workspaceId', '=', workspaceId)
        .where('key', '=', dto.key)
        .where('version', '=', dto.expectedVersion)
        .returning(['version', 'updatedAt'])
        .executeTakeFirst();
    }

    if (!saved) {
      throw new ConflictException(
        'This setting was changed by another owner. Reload and try again.',
      );
    }

    await this.auditService.log({
      event: AuditEvent.WORKSPACE_CONFIG_UPDATED,
      resourceType: AuditResource.WORKSPACE_CONFIG,
      resourceId: workspaceId,
      metadata: { key: dto.key },
    });

    return this.toItem(definition, saved.version, saved.updatedAt, 'workspace');
  }

  async delete(
    workspaceId: string,
    dto: DeleteWorkspaceConfigDto,
  ): Promise<WorkspaceConfigItem> {
    const definition = this.getDefinition(dto.key);
    const deleted = await this.db
      .deleteFrom('workspaceConfig')
      .where('workspaceId', '=', workspaceId)
      .where('key', '=', dto.key)
      .where('version', '=', dto.expectedVersion)
      .returning('id')
      .executeTakeFirst();

    if (!deleted) {
      throw new ConflictException(
        'This setting was changed by another owner. Reload and try again.',
      );
    }

    await this.auditService.log({
      event: AuditEvent.WORKSPACE_CONFIG_DELETED,
      resourceType: AuditResource.WORKSPACE_CONFIG,
      resourceId: workspaceId,
      metadata: { key: dto.key },
    });

    const environmentConfigured = this.hasEnvironmentValue(dto.key);
    return this.toItem(
      definition,
      0,
      null,
      environmentConfigured ? 'environment' : 'none',
    );
  }

  async resolveValue(
    workspaceId: string,
    key: string,
  ): Promise<string | undefined> {
    this.getDefinition(key);
    const row = await this.db
      .selectFrom('workspaceConfig')
      .select([
        'encryptedValue',
        'initializationVector',
        'authTag',
        'encryptionKeyVersion',
      ])
      .where('workspaceId', '=', workspaceId)
      .where('key', '=', key)
      .executeTakeFirst();

    if (!row) return this.configService.get<string>(key);
    if (row.encryptionKeyVersion !== ENCRYPTION_KEY_VERSION) {
      throw new Error(
        `Unsupported workspace configuration key version: ${row.encryptionKeyVersion}`,
      );
    }

    const decipher = createDecipheriv(
      ALGORITHM,
      this.encryptionKey,
      Buffer.from(row.initializationVector),
    );
    decipher.setAAD(this.aad(workspaceId, key));
    decipher.setAuthTag(Buffer.from(row.authTag));
    return Buffer.concat([
      decipher.update(Buffer.from(row.encryptedValue)),
      decipher.final(),
    ]).toString('utf8');
  }

  async resolveValues(
    workspaceId: string,
    keys: string[],
  ): Promise<Record<string, string | undefined>> {
    keys.forEach((key) => this.getDefinition(key));
    const rows = await this.db
      .selectFrom('workspaceConfig')
      .select([
        'key',
        'encryptedValue',
        'initializationVector',
        'authTag',
        'encryptionKeyVersion',
      ])
      .where('workspaceId', '=', workspaceId)
      .where('key', 'in', keys)
      .execute();
    const rowsByKey = new Map(rows.map((row) => [row.key, row]));

    return Object.fromEntries(
      keys.map((key) => {
        const row = rowsByKey.get(key);
        if (!row) return [key, this.configService.get<string>(key)];
        if (row.encryptionKeyVersion !== ENCRYPTION_KEY_VERSION) {
          throw new Error(
            `Unsupported workspace configuration key version: ${row.encryptionKeyVersion}`,
          );
        }
        const decipher = createDecipheriv(
          ALGORITHM,
          this.encryptionKey,
          Buffer.from(row.initializationVector),
        );
        decipher.setAAD(this.aad(workspaceId, key));
        decipher.setAuthTag(Buffer.from(row.authTag));
        const value = Buffer.concat([
          decipher.update(Buffer.from(row.encryptedValue)),
          decipher.final(),
        ]).toString('utf8');
        return [key, value];
      }),
    );
  }

  private encrypt(workspaceId: string, key: string, value: string) {
    const initializationVector = randomBytes(12);
    const cipher = createCipheriv(
      ALGORITHM,
      this.encryptionKey,
      initializationVector,
    );
    cipher.setAAD(this.aad(workspaceId, key));
    const encryptedValue = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return {
      encryptedValue,
      initializationVector,
      authTag: cipher.getAuthTag(),
    };
  }

  private aad(workspaceId: string, key: string): Buffer {
    return Buffer.from(`workspace:${workspaceId}:config:${key}`, 'utf8');
  }

  private getDefinition(key: string): WorkspaceConfigDefinition {
    const definition = WORKSPACE_CONFIG_BY_KEY.get(key);
    if (!definition)
      throw new BadRequestException('Unsupported workspace setting');
    return definition;
  }

  private validateValue(
    definition: WorkspaceConfigDefinition,
    rawValue: string,
  ): string {
    const value = rawValue.trim();
    if (!value) throw new BadRequestException('Value cannot be empty');
    if (definition.input === 'boolean' && !['true', 'false'].includes(value)) {
      throw new BadRequestException('Value must be true or false');
    }
    if (definition.input === 'number') {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1) {
        throw new BadRequestException('Value must be a positive integer');
      }
    }
    if (definition.options && !definition.options.includes(value)) {
      throw new BadRequestException(
        `Value must be one of: ${definition.options.join(', ')}`,
      );
    }
    return value;
  }

  private hasEnvironmentValue(key: string): boolean {
    const value = this.configService.get<string>(key);
    return value !== undefined && value !== null && String(value).length > 0;
  }

  private toItem(
    definition: WorkspaceConfigDefinition,
    version: number,
    updatedAt: Date | null,
    source: WorkspaceConfigItem['source'],
  ): WorkspaceConfigItem {
    return {
      ...definition,
      configured: source !== 'none',
      source,
      version,
      updatedAt,
    };
  }
}
