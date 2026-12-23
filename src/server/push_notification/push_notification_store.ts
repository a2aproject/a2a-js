import { TaskPushNotificationConfig } from '../../index.js';
import { ProtocolVersion } from '../../constants.js';
import { isValidVersion, majorMinor } from '../../version_utils.js';
import { ServerCallContext } from '../context.js';
import { OwnerResolver, resolveUserScope } from '../owner_resolver.js';
import { ScopedStore } from '../utils.js';

/**
 * Resolves and normalizes a push-notification config's delivery version to
 * `Major.Minor`, falling back to the creating request's version and then `'1.0'`.
 * Unparseable values are ignored so invalid strings never persist into stores.
 */
export function resolvePushProtocolVersion(
  configVersion?: string,
  requestedVersion?: string
): string {
  if (configVersion && isValidVersion(configVersion)) {
    return majorMinor(configVersion);
  }
  if (requestedVersion && isValidVersion(requestedVersion)) {
    return majorMinor(requestedVersion);
  }
  return ProtocolVersion.V1_0;
}

/**
 * A push-notification config bundled with its A2A wire version, returned by
 * the optional {@link PushNotificationStore.loadWithMetadata}. Retained for
 * legacy stores that do not populate `config.protocolVersion`;
 * {@link DefaultPushNotificationSender} prefers `config.protocolVersion` and
 * falls back to `wireVersion`.
 */
export interface StoredPushNotificationConfig {
  /** The push-notification config with `protocolVersion` resolved on save. */
  config: TaskPushNotificationConfig;
  /** The A2A wire version for notification delivery. */
  wireVersion: string;
}

/**
 * Interface for push notification configuration storage. Implementations
 * SHOULD use `context.tenant` (when present) and the authenticated
 * caller's identity to scope data access.
 */
export interface PushNotificationStore {
  /**
   * Implementations MUST assign a non-empty
   * `pushNotificationConfig.id` in place when the caller passes an empty
   * one (id is the *result* of Create, observed via the same reference
   * the caller passed in).
   */
  save(
    taskId: string,
    context: ServerCallContext,
    pushNotificationConfig: TaskPushNotificationConfig
  ): Promise<void>;

  /** Loads all stored push notification configs for the given task. */
  load(taskId: string, context: ServerCallContext): Promise<TaskPushNotificationConfig[]>;

  /**
   * Optional: loads stored configs alongside wire-version metadata.
   * Implementations that persist `TaskPushNotificationConfig.protocolVersion`
   * directly in `config` can omit this method; when absent, the sender reads
   * `config.protocolVersion` from {@link load} and defaults unset entries to
   * `'0.3'` on legacy/empty triggers or `'1.0'` on v1.x triggers. Legacy custom
   * stores that do not persist `config.protocolVersion` SHOULD implement this
   * so `'0.3'` webhooks keep receiving the v0.3 body shape across v1.x triggers.
   */
  loadWithMetadata?(
    taskId: string,
    context: ServerCallContext
  ): Promise<StoredPushNotificationConfig[]>;

  delete(taskId: string, context: ServerCallContext, configId?: string): Promise<void>;
}

/**
 * In-memory push notification config store backed by a triple-nested Map
 * (tenant -> owner -> taskId -> configs[]). Each entry resolves and persists
 * `TaskPushNotificationConfig.protocolVersion` (alongside matching
 * `wireVersion` metadata) so read APIs and the push sender honor the
 * webhook's configured A2A protocol version.
 */
export class InMemoryPushNotificationStore implements PushNotificationStore {
  private readonly _scopedStore: ScopedStore<StoredPushNotificationConfig[]>;

  constructor(ownerResolver: OwnerResolver = resolveUserScope) {
    this._scopedStore = new ScopedStore<StoredPushNotificationConfig[]>(ownerResolver);
  }

  async save(
    taskId: string,
    context: ServerCallContext,
    pushNotificationConfig: TaskPushNotificationConfig
  ): Promise<void> {
    const bucket = this._scopedStore.getOrCreateBucket(context);
    const entries = bucket.get(taskId) || [];

    // id is the *result* of Create, not an input requirement — id-less
    // Creates must produce distinct records, not silently upsert.
    if (!pushNotificationConfig.id) {
      pushNotificationConfig.id = crypto.randomUUID();
    }

    const protocolVersion = resolvePushProtocolVersion(
      pushNotificationConfig.protocolVersion,
      context.requestedVersion
    );

    const existingIndex = entries.findIndex(
      (entry) => entry.config.id === pushNotificationConfig.id
    );
    if (existingIndex !== -1) {
      entries.splice(existingIndex, 1);
    }

    // Store a deep copy with the resolved protocolVersion so caller-side reuse
    // or mutation can't drift our state or poison subsequent saves.
    // The in-place id write above is kept so callers still observe a
    // generated UUID on the object they passed.
    const storedConfig = structuredClone(pushNotificationConfig);
    storedConfig.protocolVersion = protocolVersion;
    entries.push({ config: storedConfig, wireVersion: protocolVersion });
    bucket.set(taskId, entries);
  }

  async load(taskId: string, context: ServerCallContext): Promise<TaskPushNotificationConfig[]> {
    const entries = this._scopedStore.getBucket(context)?.get(taskId);
    // Deep-clone so caller-side mutation can't reach into the store.
    return entries ? entries.map((entry) => structuredClone(entry.config)) : [];
  }

  async loadWithMetadata(
    taskId: string,
    context: ServerCallContext
  ): Promise<StoredPushNotificationConfig[]> {
    const entries = this._scopedStore.getBucket(context)?.get(taskId);
    return entries ? entries.map((entry) => structuredClone(entry)) : [];
  }

  async delete(taskId: string, context: ServerCallContext, configId?: string): Promise<void> {
    // Backward-compat: treat missing configId as the taskId.
    if (configId === undefined) {
      configId = taskId;
    }

    const bucket = this._scopedStore.getBucket(context);
    if (!bucket) {
      return;
    }

    const entries = bucket.get(taskId);
    if (!entries) {
      return;
    }

    const entryIndex = entries.findIndex((entry) => entry.config.id === configId);
    if (entryIndex !== -1) {
      entries.splice(entryIndex, 1);
    }

    if (entries.length === 0) {
      bucket.delete(taskId);
    }
  }
}
