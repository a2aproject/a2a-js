import { TaskPushNotificationConfig, StreamResponse, Task } from '../../index.js';
import { ProtocolVersion } from '../../constants.js';
import {
  isAtLeastVersion,
  isLegacyVersion,
  isValidVersion,
  majorMinor,
} from '../../version_utils.js';
import { ServerCallContext } from '../context.js';
import { PushNotificationSender } from './push_notification_sender.js';
import { PushNotificationStore, StoredPushNotificationConfig } from './push_notification_store.js';
import {
  PushNotificationSerializer,
  V1PushNotificationSerializer,
} from './push_notification_serializer.js';
import { SequentialPluginManager } from '../../plugins/manager.js';
import type { A2APlugin, PluginManager, PushRequest } from '../../plugins/types.js';

export interface DefaultPushNotificationSenderOptions {
  /** Timeout in milliseconds for the abort controller. Defaults to 5000ms. */
  timeout?: number;
  /**
   * Custom header name for the legacy token (defaults to
   * `X-A2A-Notification-Token`). Used only when `pushConfig.token` is set
   * and `pushConfig.authentication` is not.
   * @deprecated Use `pushConfig.authentication` with `AuthenticationInfo`.
   */
  tokenHeaderName?: string;
  /**
   * Per-wire-version push-notification serializers. The sender always
   * registers built-in `'1.0'` and `'1.1'` serializers
   * ({@link V1PushNotificationSerializer}) at construction time (with `'1.1'`
   * inheriting any custom `'1.0'` override unless `'1.1'` is explicitly
   * supplied); entries supplied here override those defaults and add support
   * for additional versions (e.g. legacy v0.3 via the compat layer's
   * `V03PushNotificationSerializer`).
   *
   * When a stored config carries a wire version with no registered
   * serializer, the sender logs a warning and falls back to `'1.0'`.
   *
   * The typed key set is a developer affordance; the underlying registry
   * accepts any string at runtime.
   */
  serializers?: Partial<Record<ProtocolVersion, PushNotificationSerializer>>;

  /**
   * Plugins whose push hooks run around every webhook delivery, in the given
   * order. See `@a2a-js/sdk/plugins`.
   */
  plugins?: A2APlugin[];
}

export class DefaultPushNotificationSender implements PushNotificationSender {
  private readonly pushNotificationStore: PushNotificationStore;
  private notificationChain: Map<string, Promise<unknown>>;
  private readonly options: Required<
    Omit<DefaultPushNotificationSenderOptions, 'serializers' | 'plugins'>
  >;
  private readonly serializers: Map<string, PushNotificationSerializer>;
  private readonly fallbackSerializer: PushNotificationSerializer;
  private readonly plugins: PluginManager;
  // Avoid log spam when many notifications target the same unknown version.
  private readonly warnedMissingSerializers: Set<string> = new Set();

  constructor(
    pushNotificationStore: PushNotificationStore,
    options: DefaultPushNotificationSenderOptions = {}
  ) {
    this.pushNotificationStore = pushNotificationStore;
    this.notificationChain = new Map();
    this.options = {
      timeout: options.timeout ?? 5000,
      tokenHeaderName: options.tokenHeaderName ?? 'X-A2A-Notification-Token',
    };
    this.plugins = new SequentialPluginManager(...(options.plugins ?? []));

    // Seed with the built-in v1.0 serializer, then overlay user-supplied
    // entries and default '1.1' to the resolved fallback serializer. User
    // entries with key '1.0' override the default (intentional — callers
    // may want a custom v1.0 encoding) and are inherited by '1.1' unless
    // '1.1' is overridden directly.
    const builtinV1 = new V1PushNotificationSerializer();
    this.serializers = new Map<string, PushNotificationSerializer>([
      [ProtocolVersion.V1_0, builtinV1],
    ]);
    if (options.serializers) {
      for (const [version, serializer] of Object.entries(options.serializers)) {
        if (serializer) {
          this.serializers.set(version, serializer);
        }
      }
    }
    // Resolve from the registry (not `builtinV1`) so a user who overrode
    // '1.0' has their custom serializer used for fallback too.
    this.fallbackSerializer = this.serializers.get(ProtocolVersion.V1_0) ?? builtinV1;
    if (!this.serializers.has(ProtocolVersion.V1_1)) {
      this.serializers.set(ProtocolVersion.V1_1, this.fallbackSerializer);
    }
  }

  async send(
    streamResponse: StreamResponse,
    context: ServerCallContext,
    task?: Task
  ): Promise<void> {
    const taskId = this._getTaskId(streamResponse);
    // Stand-alone messages with no task association can't have a
    // registered push config — skip the store round-trip.
    if (!taskId) {
      return;
    }

    const storedConfigs = await this._loadStoredConfigs(taskId, context);
    if (!storedConfigs || storedConfigs.length === 0) {
      return;
    }

    const lastPromise = this.notificationChain.get(taskId) ?? Promise.resolve();
    // Chain promises so notifications for the same task are sent
    // sequentially; once resolved the GC can clean them up so memory
    // doesn't grow linearly with the number of notifications sent.
    const newPromise = lastPromise
      .catch(() => {})
      .then(async () => {
        const dispatches = storedConfigs.map(async (storedConfig) => {
          try {
            await this._dispatchNotification(streamResponse, storedConfig, taskId, task);
          } catch (error) {
            console.error(
              `Error sending push notification for task_id=${taskId} to URL: ${storedConfig.config.url}. Error:`,
              error
            );
          }
        });
        await Promise.all(dispatches);
      });
    this.notificationChain.set(taskId, newPromise);

    return newPromise.finally(() => {
      if (this.notificationChain.get(taskId) === newPromise) {
        this.notificationChain.delete(taskId);
      }
    });
  }

  /**
   * Returns the task id associated with a {@link StreamResponse}.
   * Returns an empty string for stand-alone messages with no task
   * association; the sender skips dispatch in that case.
   */
  private _getTaskId(streamResponse: StreamResponse): string {
    const payload = streamResponse.payload;
    if (!payload) {
      throw new Error('StreamResponse payload is undefined');
    }
    switch (payload.$case) {
      case 'task':
        return payload.value.id;
      case 'statusUpdate':
      case 'artifactUpdate':
      case 'messageUpdate':
      case 'message':
        return payload.value.taskId ?? '';
      case 'error':
        // A StreamError is returned only to the caller that sent the rejected
        // request, never to push notification webhooks.
        return '';
      default: {
        const _exhaustive: never = payload;
        throw new Error(`Unknown payload case: ${(_exhaustive as { $case: string }).$case}`);
      }
    }
  }

  /**
   * Resolves stored configs from the {@link PushNotificationStore},
   * preferring {@link PushNotificationStore.loadWithMetadata} when available.
   *
   * Effective wire version precedence per entry is `config.protocolVersion`,
   * then `wireVersion` metadata (when provided by `loadWithMetadata`), then
   * `'0.3'` for legacy/unversioned triggering contexts or `'1.0'` for v1.x
   * triggers, normalized to `Major.Minor`.
   */
  private async _loadStoredConfigs(
    taskId: string,
    context: ServerCallContext
  ): Promise<StoredPushNotificationConfig[]> {
    // Preserve v0.3 fallback on legacy/unversioned triggers while capping v1.x
    // triggers at '1.0' so messageUpdate never leaks to unversioned webhooks.
    const fallbackVersion = isLegacyVersion(context.requestedVersion)
      ? ProtocolVersion.V0_3
      : ProtocolVersion.V1_0;
    const resolveEffectiveVersion = (configVersion?: string, metadataVersion?: string): string => {
      if (configVersion && isValidVersion(configVersion)) {
        return majorMinor(configVersion);
      }
      if (metadataVersion && isValidVersion(metadataVersion)) {
        return majorMinor(metadataVersion);
      }
      return fallbackVersion;
    };
    if (this.pushNotificationStore.loadWithMetadata) {
      const entries = await this.pushNotificationStore.loadWithMetadata(taskId, context);
      return entries.map((entry) => ({
        config: entry.config,
        wireVersion: resolveEffectiveVersion(entry.config.protocolVersion, entry.wireVersion),
      }));
    }
    const plain = await this.pushNotificationStore.load(taskId, context);
    return plain.map((config) => ({
      config,
      wireVersion: resolveEffectiveVersion(config.protocolVersion),
    }));
  }

  /**
   * Resolves the serializer registered for the given wire version,
   * falling back to v1.0 (with a one-time warning) when no entry is
   * registered.
   */
  private _resolveSerializer(wireVersion: string): PushNotificationSerializer {
    const serializer =
      this.serializers.get(wireVersion) ?? this.serializers.get(majorMinor(wireVersion));
    if (serializer) {
      return serializer;
    }
    if (!this.warnedMissingSerializers.has(wireVersion)) {
      this.warnedMissingSerializers.add(wireVersion);
      console.warn(
        `No push notification serializer registered for wire version '${wireVersion}'; ` +
          `falling back to '${ProtocolVersion.V1_0}'. Register one via ` +
          `DefaultPushNotificationSenderOptions.serializers to silence this warning.`
      );
    }
    return this.fallbackSerializer;
  }

  /**
   * Builds the auth headers for a push notification request. Priority:
   * `pushConfig.authentication` (scheme + credentials) → `Authorization`
   * header; otherwise `pushConfig.token` → legacy token header.
   */
  private _buildAuthHeaders(pushConfig: TaskPushNotificationConfig): Record<string, string> {
    const headers: Record<string, string> = {};

    if (pushConfig.authentication?.scheme && pushConfig.authentication?.credentials) {
      headers['Authorization'] =
        `${pushConfig.authentication.scheme} ${pushConfig.authentication.credentials}`;
    } else if (pushConfig.token) {
      headers[this.options.tokenHeaderName] = pushConfig.token;
    }

    return headers;
  }

  private async _dispatchNotification(
    streamResponse: StreamResponse,
    storedConfig: StoredPushNotificationConfig,
    taskId: string,
    task?: Task
  ): Promise<void> {
    const { config: pushConfig, wireVersion } = storedConfig;
    // TaskMessageUpdateEvent is only emitted to webhooks on A2A >= 1.1.
    if (
      streamResponse.payload?.$case === 'messageUpdate' &&
      !isAtLeastVersion(wireVersion, ProtocolVersion.V1_1)
    ) {
      return;
    }
    const url = pushConfig.url;
    const request: PushRequest = {
      taskId,
      url,
      headers: this._buildAuthHeaders(pushConfig),
      event: streamResponse,
      skip: false,
      state: new Map(),
    };
    const hooks = this.plugins.hasPushHooks;
    let start: number | undefined;
    let statusCode: number | undefined;
    let error: unknown;
    try {
      const serializer = this._resolveSerializer(wireVersion);
      const { body, contentType } = serializer.serialize(streamResponse, task);
      request.headers['Content-Type'] = contentType;

      // A throwing hook fails this delivery; `send` logs it like a failed POST.
      if (hooks) await this.plugins.beforePushSend(request);
      if (request.skip) return;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.options.timeout);
      start = performance.now();
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: request.headers,
          body,
          signal: controller.signal,
        });
        statusCode = response.status;

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        console.info(`Push notification sent for task_id=${taskId} to URL: ${url}`);
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (dispatchError) {
      error = dispatchError;
      throw dispatchError;
    } finally {
      if (hooks) {
        await this.plugins.onPushSent({
          request,
          // Only the HTTP request is timed; 0 when it was never sent.
          durationMs: start === undefined ? 0 : performance.now() - start,
          statusCode,
          error,
          skipped: request.skip,
        });
      }
    }
  }
}
