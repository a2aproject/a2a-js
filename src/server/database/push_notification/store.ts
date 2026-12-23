import type { Kysely } from 'kysely';

import type { TaskPushNotificationConfig } from '../../../types/pb/a2a.js';
import type { ServerCallContext } from '../../context.js';
import { type OwnerResolver, resolveUserScope } from '../../owner_resolver.js';
import {
  resolvePushProtocolVersion,
  type PushNotificationStore,
  type StoredPushNotificationConfig,
} from '../../push_notification/push_notification_store.js';
import { callerScope } from '../../utils.js';
import { dialectOf, type DialectName } from '../dialect.js';
import {
  PUSH_NOTIFICATION_TABLE,
  PUSH_NOTIFICATION_TABLE_COLUMNS,
  PUSH_NOTIFICATION_TABLE_KEY_COLUMNS,
  type PushNotificationDatabase,
} from './schema.js';
import {
  fromPushNotificationConfigRow,
  toPushNotificationConfigRow,
  type PushNotificationConfigScope,
} from './serialization.js';

export interface DatabasePushNotificationStoreOptions {
  /** Defaults to {@link resolveUserScope}. */
  readonly ownerResolver?: OwnerResolver;
  /**
   * Table to read and write. Defaults to {@link PUSH_NOTIFICATION_TABLE}, and must be
   * the table `pushNotificationStoreMigrations` created.
   */
  readonly tableName?: string;
}

/**
 * {@link PushNotificationStore} backed by a database.
 *
 * The caller builds the {@link Kysely} instance and can type it with any schema: the
 * store names its table at runtime, so one connection can serve other stores and the
 * application's own tables too.
 * The table must already exist, migrating is an operator step, not something
 * the store does on first use.
 *
 * Each config's webhook URL, token and authentication credentials are stored as
 * plain text in the `config_data` column. See "Security and Data Retention" in
 * docs/persistent-stores.md for how to protect them and remove them once their task
 * has finished.
 */
export class DatabasePushNotificationStore<DB = unknown> implements PushNotificationStore {
  private readonly db: Kysely<PushNotificationDatabase>;
  private readonly ownerResolver: OwnerResolver;
  private readonly dialect: DialectName;
  private readonly tableName: string;

  constructor(db: Kysely<DB>, options: DatabasePushNotificationStoreOptions = {}) {
    // Safe: the table is named at runtime, so the caller's schema type is never used.
    // Kysely only accepts an exact schema type, so the conversion goes through unknown.
    this.db = db as unknown as Kysely<PushNotificationDatabase>;
    this.ownerResolver = options.ownerResolver ?? resolveUserScope;
    this.tableName = options.tableName ?? PUSH_NOTIFICATION_TABLE;
    // Fixed for the connection's lifetime, and rejects an engine we cannot
    // write to here rather than on the first save.
    this.dialect = dialectOf(db);
  }

  private scopeOf(taskId: string, context: ServerCallContext): PushNotificationConfigScope {
    // Shared with the in-memory stores, so one caller reaches the same data
    // through either.
    return { ...callerScope(context, this.ownerResolver), taskId };
  }

  async save(
    taskId: string,
    context: ServerCallContext,
    pushNotificationConfig: TaskPushNotificationConfig
  ): Promise<void> {
    // id is the *result* of Create, written onto the caller's object so it
    // observes what was assigned.
    if (!pushNotificationConfig.id) {
      pushNotificationConfig.id = crypto.randomUUID();
    }
    pushNotificationConfig.protocolVersion = resolvePushProtocolVersion(
      pushNotificationConfig.protocolVersion,
      context.requestedVersion
    );

    const row = toPushNotificationConfigRow(this.scopeOf(taskId, context), {
      config: pushNotificationConfig,
      wireVersion: pushNotificationConfig.protocolVersion,
    });

    const replaceable = {
      config_data: row.config_data,
      protocol_version: row.protocol_version,
    };
    const insert = this.db.insertInto(this.tableName).values(row);
    await (
      this.dialect === 'mysql'
        ? insert.onDuplicateKeyUpdate(replaceable)
        : insert.onConflict((clause) =>
            clause.columns([...PUSH_NOTIFICATION_TABLE_KEY_COLUMNS]).doUpdateSet(replaceable)
          )
    ).execute();
  }

  async load(taskId: string, context: ServerCallContext): Promise<TaskPushNotificationConfig[]> {
    const stored = await this.loadWithMetadata(taskId, context);
    // Discarding the wire version, which is not needed here.
    return stored.map((entry) => entry.config);
  }

  async loadWithMetadata(
    taskId: string,
    context: ServerCallContext
  ): Promise<StoredPushNotificationConfig[]> {
    const scope = this.scopeOf(taskId, context);

    const rows = await this.db
      .selectFrom(this.tableName)
      .select([...PUSH_NOTIFICATION_TABLE_COLUMNS])
      .where('tenant', '=', scope.tenant)
      .where('owner', '=', scope.owner)
      .where('task_id', '=', scope.taskId)
      .execute();

    const stored: StoredPushNotificationConfig[] = [];
    for (const row of rows) {
      try {
        stored.push(fromPushNotificationConfigRow(row));
      } catch (error) {
        // One unreadable row must not lose the rest.
        console.error(
          `Skipping push notification config "${row.config_id}" on task "${row.task_id}" ` +
            `for owner "${scope.owner}" in tenant "${scope.tenant}": it could not be read.`,
          error
        );
      }
    }
    return stored;
  }

  async delete(taskId: string, context: ServerCallContext, configId?: string): Promise<void> {
    // Optional on the interface. Ambiguous when absent, so reject rather than guess.
    if (configId === undefined) {
      throw new Error('Deleting a push notification config needs its configId.');
    }

    const scope = this.scopeOf(taskId, context);

    await this.db
      .deleteFrom(this.tableName)
      .where('tenant', '=', scope.tenant)
      .where('owner', '=', scope.owner)
      .where('task_id', '=', scope.taskId)
      .where('config_id', '=', configId)
      .execute();
  }
}
