import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Server } from 'http';
import { AddressInfo } from 'net';
import express, { Request, Response } from 'express';

import { DefaultPushNotificationSender } from '../../src/server/push_notification/default_push_notification_sender.js';
import { createLegacyAwarePushNotificationSender } from '../../src/compat/v0_3/server/push_notification/index.js';
import {
  InMemoryPushNotificationStore,
  PushNotificationStore,
} from '../../src/server/push_notification/push_notification_store.js';
import {
  PushNotificationSerializer,
  SerializedPushNotification,
  V1PushNotificationSerializer,
} from '../../src/server/push_notification/push_notification_serializer.js';
import { ServerCallContext } from '../../src/server/context.js';
import type { A2APlugin, PushResult } from '../../src/plugins/index.js';
import { DefaultRequestHandler } from '../../src/server/request_handler/default_request_handler.js';
import { InMemoryTaskStore } from '../../src/server/store.js';
import { MockAgentExecutor, fakeTaskExecute } from './mocks/agent-executor.mock.js';
import {
  AgentCard,
  Message,
  Role,
  StreamResponse,
  Task,
  TaskPushNotificationConfig,
  TaskState,
} from '../../src/types/index.js';
import {
  A2A_CONTENT_TYPE,
  A2A_LEGACY_PROTOCOL_VERSION,
  A2A_PROTOCOL_VERSION,
  ProtocolVersion,
} from '../../src/constants.js';

type Captured = {
  body: any;
  rawBody: string;
  headers: Record<string, string | undefined>;
  url: string;
};

function makeStatusUpdate(taskId: string, contextId = 'ctx-test'): StreamResponse {
  return {
    payload: {
      $case: 'statusUpdate',
      value: {
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: undefined,
          timestamp: '2026-04-15T14:00:00Z',
        },
        metadata: {},
      },
    },
  };
}

function makeMessage(taskId: string): StreamResponse {
  return {
    payload: {
      $case: 'message',
      value: {
        messageId: 'm-1',
        role: Role.ROLE_AGENT,
        parts: [],
        contextId: 'ctx-test',
        taskId,
        extensions: [],
        metadata: {},
        referenceTaskIds: [],
      },
    },
  };
}

function makeMessageUpdate(taskId: string, contextId = 'ctx-test'): StreamResponse {
  return {
    payload: {
      $case: 'messageUpdate',
      value: {
        taskId,
        contextId,
        message: {
          messageId: 'm-update-1',
          role: Role.ROLE_USER,
          parts: [],
          contextId,
          taskId,
          extensions: [],
          metadata: {},
          referenceTaskIds: [],
        },
        metadata: {},
        generation: 2,
      },
    },
  };
}

function makeConfig(
  url: string,
  overrides: Partial<TaskPushNotificationConfig> = {}
): TaskPushNotificationConfig {
  return {
    tenant: '',
    taskId: '',
    id: 'cfg-1',
    url,
    token: '',
    authentication: undefined,
    ...overrides,
  };
}

describe('DefaultPushNotificationSender serializer registry', () => {
  let received: Captured[];
  let server: Server;
  let baseUrl: string;
  let store: InMemoryPushNotificationStore;

  beforeEach(async () => {
    received = [];
    store = new InMemoryPushNotificationStore();
    const app = express();
    // Accept any content type so the webhook can decode either v1.0 or v0.3.
    app.use(express.text({ type: '*/*' }));
    app.post('/notify', (req: Request, res: Response) => {
      const rawBody = typeof req.body === 'string' ? req.body : '';
      received.push({
        body: rawBody ? JSON.parse(rawBody) : undefined,
        rawBody,
        headers: req.headers as Record<string, string | undefined>,
        url: req.url,
      });
      res.status(200).json({ ok: true });
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const port = (server.address() as AddressInfo).port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    vi.restoreAllMocks();
  });

  it('uses the built-in v1.0 serializer for v1.0-tagged configs (regression)', async () => {
    const sender = new DefaultPushNotificationSender(store);
    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });
    await store.save('task-v1', ctxV1, makeConfig(`${baseUrl}/notify`));

    await sender.send(makeStatusUpdate('task-v1'), ctxV1);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(received[0].body).toEqual(StreamResponse.toJSON(makeStatusUpdate('task-v1')));
  });

  it('routes to a custom serializer registered for a non-default wire version', async () => {
    const v03Serializer: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '{"kind":"task","fake":"v0.3-body"}', contentType: 'application/json' };
      },
    };
    const sender = new DefaultPushNotificationSender(store, {
      serializers: { [A2A_LEGACY_PROTOCOL_VERSION]: v03Serializer },
    });
    const ctxV03 = new ServerCallContext({ requestedVersion: A2A_LEGACY_PROTOCOL_VERSION });
    await store.save('task-v03', ctxV03, makeConfig(`${baseUrl}/notify`));

    await sender.send(makeStatusUpdate('task-v03'), ctxV03);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe('application/json');
    expect(received[0].body).toEqual({ kind: 'task', fake: 'v0.3-body' });
  });

  it('ignores the patch of a stored wire version when picking a serializer', async () => {
    const v03Serializer: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '{"v":"0.3"}', contentType: 'application/json' };
      },
    };
    const sender = new DefaultPushNotificationSender(store, {
      serializers: { [A2A_LEGACY_PROTOCOL_VERSION]: v03Serializer },
    });
    const ctx = new ServerCallContext({ requestedVersion: '0.3.0' });
    await store.save('task-v030', ctx, makeConfig(`${baseUrl}/notify`));

    await sender.send(makeStatusUpdate('task-v030'), ctx);

    expect(received[0].body).toEqual({ v: '0.3' });
  });

  it('uses the right serializer per stored entry when configs on one task have mixed versions', async () => {
    const v03Serializer: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '{"v":"0.3"}', contentType: 'application/json' };
      },
    };
    const sender = new DefaultPushNotificationSender(store, {
      serializers: { [A2A_LEGACY_PROTOCOL_VERSION]: v03Serializer },
    });

    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });
    const ctxV03 = new ServerCallContext({ requestedVersion: A2A_LEGACY_PROTOCOL_VERSION });

    await store.save('task-mix', ctxV1, makeConfig(`${baseUrl}/notify`, { id: 'v1-cfg' }));
    await store.save('task-mix', ctxV03, makeConfig(`${baseUrl}/notify`, { id: 'v03-cfg' }));

    await sender.send(makeStatusUpdate('task-mix'), ctxV1);

    expect(received).toHaveLength(2);
    const bodies = received.map((r) => r.rawBody).sort();
    expect(bodies).toContain('{"v":"0.3"}');
    expect(bodies.some((b) => b.includes('"statusUpdate"'))).toBe(true);
  });

  it('falls back to the v1.0 serializer with a one-time warning for unknown wire versions', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sender = new DefaultPushNotificationSender(store);
    // Register two configs under an unknown wire version on the same task so
    // we can verify the warning is emitted only once per instance per
    // unknown version.
    const ctxUnknown = new ServerCallContext({ requestedVersion: '99.99' });
    await store.save('task-unknown', ctxUnknown, makeConfig(`${baseUrl}/notify`, { id: 'cfg-a' }));
    await store.save('task-unknown', ctxUnknown, makeConfig(`${baseUrl}/notify`, { id: 'cfg-b' }));

    await sender.send(makeStatusUpdate('task-unknown'), ctxUnknown);

    expect(received).toHaveLength(2);
    // Both dispatches must produce v1.0 bodies.
    for (const r of received) {
      expect(r.headers['content-type']).toBe(A2A_CONTENT_TYPE);
    }
    // Only one warning despite two missing-serializer lookups.
    const matching = warn.mock.calls.filter((args) =>
      String(args[0]).includes("wire version '99.99'")
    );
    expect(matching).toHaveLength(1);
  });

  it('user-supplied serializers[1.0] override the built-in v1.0 serializer', async () => {
    const customV1: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '"custom-v1-body"', contentType: 'application/custom' };
      },
    };
    const sender = new DefaultPushNotificationSender(store, {
      serializers: { [A2A_PROTOCOL_VERSION]: customV1 },
    });
    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });
    await store.save('task-override', ctxV1, makeConfig(`${baseUrl}/notify`));

    await sender.send(makeStatusUpdate('task-override'), ctxV1);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe('application/custom');
    expect(received[0].rawBody).toBe('"custom-v1-body"');
  });

  it('preserves auth headers alongside serializer-supplied content type', async () => {
    const sender = new DefaultPushNotificationSender(store);
    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });
    await store.save(
      'task-auth',
      ctxV1,
      makeConfig(`${baseUrl}/notify`, {
        authentication: { scheme: 'Bearer', credentials: 'token-xyz' },
      })
    );

    await sender.send(makeStatusUpdate('task-auth'), ctxV1);

    expect(received).toHaveLength(1);
    expect(received[0].headers['authorization']).toBe('Bearer token-xyz');
    expect(received[0].headers['content-type']).toBe(A2A_CONTENT_TYPE);
  });

  it('delivers message payloads with task association per §4.3.3', async () => {
    // Push notifications accept all four StreamResponse payload
    // variants. The built-in v1.0 serializer encodes the message as part
    // of the canonical StreamResponse JSON wrapper.
    const sender = new DefaultPushNotificationSender(store);
    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });
    await store.save('task-msg', ctxV1, makeConfig(`${baseUrl}/notify`));

    await sender.send(makeMessage('task-msg'), ctxV1);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(received[0].body).toEqual(StreamResponse.toJSON(makeMessage('task-msg')));
  });

  it('silently skips dispatch for stand-alone messages (no task association)', async () => {
    // Message-only stream pattern: no taskId means no config can ever
    // match. Sender returns silently without hitting the store.
    const sender = new DefaultPushNotificationSender(store);
    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });

    await sender.send(makeMessage(''), ctxV1);

    expect(received).toHaveLength(0);
  });

  it('fallback path: uses context.requestedVersion when the store omits loadWithMetadata', async () => {
    // Custom store path: when loadWithMetadata is absent, the sender tags
    // each entry with the wire version of the triggering request. A v0.3
    // trigger picks up the registered V03 serializer.
    const customConfig = makeConfig(`${baseUrl}/notify`, { id: 'cfg-leg' });
    const customStore: PushNotificationStore = {
      save: vi.fn(async () => {}),
      load: vi.fn(async () => [customConfig]),
      delete: vi.fn(async () => {}),
    };
    const v03Serializer: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '{"v":"0.3-fallback"}', contentType: 'application/json' };
      },
    };
    const sender = new DefaultPushNotificationSender(customStore, {
      serializers: { [ProtocolVersion.V0_3]: v03Serializer },
    });
    const ctxV03 = new ServerCallContext({ requestedVersion: A2A_LEGACY_PROTOCOL_VERSION });

    await sender.send(makeStatusUpdate('task-leg'), ctxV03);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe('application/json');
    expect(received[0].rawBody).toBe('{"v":"0.3-fallback"}');
    expect(customStore.load).toHaveBeenCalledTimes(1);
  });

  it("fallback path: defaults to '0.3' per §3.6.2 when context has no version", async () => {
    // Defensive: a context constructed without requestedVersion (e.g. by a
    // caller bypassing the transport layer) must still fall back to '0.3'.
    const customConfig = makeConfig(`${baseUrl}/notify`, { id: 'cfg-defensive' });
    const customStore: PushNotificationStore = {
      save: vi.fn(async () => {}),
      load: vi.fn(async () => [customConfig]),
      delete: vi.fn(async () => {}),
    };
    const v03Serializer: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '{"v":"defensive-0.3"}', contentType: 'application/json' };
      },
    };
    const sender = new DefaultPushNotificationSender(customStore, {
      serializers: { [ProtocolVersion.V0_3]: v03Serializer },
    });
    const ctxEmpty = new ServerCallContext({ requestedVersion: '' });

    await sender.send(makeStatusUpdate('task-defensive'), ctxEmpty);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe('application/json');
    expect(received[0].rawBody).toBe('{"v":"defensive-0.3"}');
  });

  it("fallback path: caps unversioned custom-store configs at '1.0' on v1.1 triggers so messageUpdate does not leak", async () => {
    const customConfig = makeConfig(`${baseUrl}/notify`, { id: 'cfg-unversioned' });
    const customStore: PushNotificationStore = {
      save: vi.fn(async () => {}),
      load: vi.fn(async () => [customConfig]),
      delete: vi.fn(async () => {}),
    };
    const sender = new DefaultPushNotificationSender(customStore);
    const ctxV11 = new ServerCallContext({ requestedVersion: ProtocolVersion.V1_1 });

    await sender.send(makeMessageUpdate('task-unversioned'), ctxV11);
    expect(received).toHaveLength(0);

    await sender.send(makeStatusUpdate('task-unversioned'), ctxV11);
    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(received[0].headers['a2a-version']).toBeUndefined();
  });

  it('bare-minimum v1.0 setup: custom store without loadWithMetadata sends v1.0 bodies and emits no warning', async () => {
    // Mirrors the README claim: a pure-v1.0 user with NO compat opt-in must
    // not see any compat-layer noise (no warnings, no body shape mismatch)
    // even when using a custom PushNotificationStore that does not
    // implement loadWithMetadata.
    const customConfig = makeConfig(`${baseUrl}/notify`, { id: 'cfg-bare-v1' });
    const customStore: PushNotificationStore = {
      save: vi.fn(async () => {}),
      load: vi.fn(async () => [customConfig]),
      delete: vi.fn(async () => {}),
      // Intentionally omits loadWithMetadata.
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Default sender — only the built-in V1 serializer. No compat opt-in.
    const sender = new DefaultPushNotificationSender(customStore);
    const ctxV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });

    await sender.send(makeStatusUpdate('task-bare-v1'), ctxV1);

    // Webhook receives the canonical v1.0 body and content-type.
    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(received[0].body).toEqual(StreamResponse.toJSON(makeStatusUpdate('task-bare-v1')));
    // No warnings of any kind — pure v1.0 users have no reason to see
    // compat-layer logs.
    expect(warn).not.toHaveBeenCalled();
  });

  it('delivers v1.1 configs without warning and inherits a custom 1.0 serializer unless 1.1 is overridden', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctxV11 = new ServerCallContext({ requestedVersion: ProtocolVersion.V1_1 });
    await store.save(
      'task-v11',
      ctxV11,
      makeConfig(`${baseUrl}/notify`, { protocolVersion: ProtocolVersion.V1_1 })
    );

    const defaultSender = new DefaultPushNotificationSender(store);
    await defaultSender.send(makeStatusUpdate('task-v11'), ctxV11);

    expect(received).toHaveLength(1);
    expect(received[0].headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(received[0].headers['a2a-version']).toBeUndefined();
    expect(received[0].body).toEqual(StreamResponse.toJSON(makeStatusUpdate('task-v11')));
    expect(warnSpy).not.toHaveBeenCalled();

    const customV1: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '"custom-v1-body"', contentType: 'application/custom-v1' };
      },
    };
    const customV11: PushNotificationSerializer = {
      serialize(): SerializedPushNotification {
        return { body: '"custom-v11-body"', contentType: 'application/custom-v11' };
      },
    };

    const inheritedSender = new DefaultPushNotificationSender(store, {
      serializers: { [ProtocolVersion.V1_0]: customV1 },
    });
    await inheritedSender.send(makeStatusUpdate('task-v11'), ctxV11);
    expect(received[1].headers['content-type']).toBe('application/custom-v1');
    expect(received[1].rawBody).toBe('"custom-v1-body"');

    const overriddenSender = new DefaultPushNotificationSender(store, {
      serializers: { [ProtocolVersion.V1_0]: customV1, [ProtocolVersion.V1_1]: customV11 },
    });
    await overriddenSender.send(makeStatusUpdate('task-v11'), ctxV11);
    expect(received[2].headers['content-type']).toBe('application/custom-v11');
    expect(received[2].rawBody).toBe('"custom-v11-body"');
  });

  it('routes by config.protocolVersion rather than triggering context on custom stores without loadWithMetadata', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const customStore: PushNotificationStore = {
      save: vi.fn(async () => {}),
      load: vi.fn(async () => [
        makeConfig(`${baseUrl}/notify?v=0.3`, {
          id: 'cfg-03',
          protocolVersion: ProtocolVersion.V0_3,
        }),
        makeConfig(`${baseUrl}/notify?v=1.1`, { id: 'cfg-11', protocolVersion: '1.1.0' }),
      ]),
      delete: vi.fn(async () => {}),
    };
    const sender = createLegacyAwarePushNotificationSender(customStore);
    const ctxV10 = new ServerCallContext({ requestedVersion: ProtocolVersion.V1_0 });
    const statusEvent = makeStatusUpdate('task-custom-versioned');

    await sender.send(statusEvent, ctxV10);

    expect(received).toHaveLength(2);
    const legacyDelivery = received.find((entry) => entry.url === '/notify?v=0.3');
    const v11Delivery = received.find((entry) => entry.url === '/notify?v=1.1');
    expect(legacyDelivery?.headers['content-type']).toBe('application/json');
    expect(legacyDelivery?.body).toMatchObject({
      kind: 'status-update',
      taskId: 'task-custom-versioned',
    });
    expect(v11Delivery?.headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(v11Delivery?.body).toEqual(StreamResponse.toJSON(statusEvent));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('delivers messageUpdate only to 1.1+ configs and silently skips 1.0 and 0.3 configs', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const beforePushSend = vi.fn();
    const onPushSent = vi.fn();

    await store.save(
      'task-msg-update',
      new ServerCallContext({ requestedVersion: ProtocolVersion.V0_3 }),
      makeConfig(`${baseUrl}/notify?v=0.3`, {
        id: 'cfg-03',
        protocolVersion: ProtocolVersion.V0_3,
      })
    );
    await store.save(
      'task-msg-update',
      new ServerCallContext({ requestedVersion: ProtocolVersion.V1_0 }),
      makeConfig(`${baseUrl}/notify?v=1.0`, {
        id: 'cfg-10',
        protocolVersion: ProtocolVersion.V1_0,
      })
    );
    await store.save(
      'task-msg-update',
      new ServerCallContext({ requestedVersion: ProtocolVersion.V1_1 }),
      makeConfig(`${baseUrl}/notify?v=1.1`, {
        id: 'cfg-11',
        protocolVersion: ProtocolVersion.V1_1,
      })
    );
    await store.save(
      'task-msg-update',
      new ServerCallContext({ requestedVersion: '2.0' }),
      makeConfig(`${baseUrl}/notify?v=2.0`, {
        id: 'cfg-20',
        protocolVersion: '2.0',
      })
    );

    const v2Serializer: PushNotificationSerializer = {
      serialize(response): SerializedPushNotification {
        return {
          body: JSON.stringify(StreamResponse.toJSON(response)),
          contentType: A2A_CONTENT_TYPE,
        };
      },
    };
    const sender = createLegacyAwarePushNotificationSender(store, {
      serializers: { '2.0': v2Serializer } as Record<string, PushNotificationSerializer>,
      plugins: [{ name: 'push-gate', beforePushSend, onPushSent }],
    });
    const messageUpdateEvent = makeMessageUpdate('task-msg-update');

    await sender.send(
      messageUpdateEvent,
      new ServerCallContext({ requestedVersion: ProtocolVersion.V1_1 })
    );

    expect(received.map((entry) => entry.url).sort()).toEqual(['/notify?v=1.1', '/notify?v=2.0']);
    for (const delivery of received) {
      expect(delivery.headers['content-type']).toBe(A2A_CONTENT_TYPE);
      expect(delivery.body).toEqual(StreamResponse.toJSON(messageUpdateEvent));
    }
    expect(beforePushSend).toHaveBeenCalledTimes(2);
    expect(onPushSent).toHaveBeenCalledTimes(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('prefers config.protocolVersion over wireVersion and applies trigger fallback when loadWithMetadata returns empty wireVersion', async () => {
    const customStore: PushNotificationStore = {
      save: vi.fn(async () => {}),
      load: vi.fn(async () => []),
      loadWithMetadata: vi.fn(async () => [
        {
          config: makeConfig(`${baseUrl}/notify?cfg=override`, {
            id: 'cfg-override',
            protocolVersion: ProtocolVersion.V1_1,
          }),
          wireVersion: ProtocolVersion.V0_3,
        },
        {
          config: makeConfig(`${baseUrl}/notify?cfg=empty-meta`, { id: 'cfg-empty-meta' }),
          wireVersion: '',
        },
      ]),
      delete: vi.fn(async () => {}),
    };
    const sender = createLegacyAwarePushNotificationSender(customStore);
    const taskSnapshot: Task = {
      id: 'task-precedence',
      contextId: 'ctx-test',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [],
      metadata: {},
    };

    // On a legacy trigger, empty metadata falls back to v0.3 while explicit protocolVersion 1.1 stays v1.1.
    await sender.send(
      makeStatusUpdate('task-precedence'),
      new ServerCallContext({ requestedVersion: ProtocolVersion.V0_3 }),
      taskSnapshot
    );

    const byUrl = new Map(received.map((entry) => [entry.url, entry]));
    expect(byUrl.get('/notify?cfg=override')?.headers['content-type']).toBe(A2A_CONTENT_TYPE);
    expect(byUrl.get('/notify?cfg=empty-meta')?.headers['content-type']).toBe('application/json');

    // On a v1.1 trigger, empty metadata caps at 1.0 (withholding messageUpdate), while explicit 1.1 receives it.
    received.length = 0;
    await sender.send(
      makeMessageUpdate('task-precedence'),
      new ServerCallContext({ requestedVersion: ProtocolVersion.V1_1 }),
      taskSnapshot
    );
    expect(received.map((entry) => entry.url)).toEqual(['/notify?cfg=override']);
  });
});

describe('V1PushNotificationSerializer', () => {
  it('emits StreamResponse.toJSON body and the v1.0 content type', () => {
    const serializer = new V1PushNotificationSerializer();
    const event = makeStatusUpdate('task-x');
    const result = serializer.serialize(event);
    expect(result.contentType).toBe(A2A_CONTENT_TYPE);
    expect(JSON.parse(result.body)).toEqual(StreamResponse.toJSON(event));
  });
});

describe('DefaultPushNotificationSender push plugin hooks', () => {
  const httpResponse = (status: number, statusText = '') => ({
    ok: status >= 200 && status < 300,
    status,
    statusText,
  });
  const context = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });
  let store: InMemoryPushNotificationStore;
  let fetchMock: ReturnType<typeof vi.fn>;
  let results: PushResult[];

  function sender(plugin: Partial<A2APlugin> = {}): DefaultPushNotificationSender {
    return new DefaultPushNotificationSender(store, {
      plugins: [{ name: 'push', onPushSent: (r) => void results.push(r), ...plugin }],
    });
  }

  beforeEach(async () => {
    store = new InMemoryPushNotificationStore();
    await store.save('t1', context, makeConfig('https://hook.example/notify', { token: 'tok' }));
    fetchMock = vi.fn().mockResolvedValue(httpResponse(200));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    results = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends headers added in beforePushSend and reports the result', async () => {
    const event = makeStatusUpdate('t1');

    await sender({
      beforePushSend: (req) => {
        req.headers['traceparent'] = 'tp-1';
        req.state.set('start', 1);
      },
    }).send(event, context);

    const sentHeaders = fetchMock.mock.calls[0][1].headers;
    expect(sentHeaders).toMatchObject({ 'X-A2A-Notification-Token': 'tok', traceparent: 'tp-1' });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ statusCode: 200, error: undefined, skipped: false });
    expect(results[0].request).toMatchObject({
      taskId: 't1',
      url: 'https://hook.example/notify',
      event,
    });
    expect(results[0].request.state.get('start')).toBe(1);
    expect(results[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('reports the status and error of a failed delivery', async () => {
    fetchMock.mockResolvedValue(httpResponse(503, 'Unavailable'));

    await sender().send(makeStatusUpdate('t1'), context);

    expect(results[0]).toMatchObject({ statusCode: 503, skipped: false });
    expect(String(results[0].error)).toContain('HTTP 503');
  });

  it('reports a network error with no status code', async () => {
    const failure = new TypeError('fetch failed');
    fetchMock.mockRejectedValue(failure);

    await sender().send(makeStatusUpdate('t1'), context);

    expect(results[0]).toMatchObject({ statusCode: undefined, error: failure });
  });

  it('drops the delivery when beforePushSend sets skip', async () => {
    await sender({ beforePushSend: (req) => void (req.skip = true) }).send(
      makeStatusUpdate('t1'),
      context
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ skipped: true, error: undefined, durationMs: 0 });
  });

  it('reports a serializer error without sending', async () => {
    const failure = new Error('cannot serialize');
    const pushSender = new DefaultPushNotificationSender(store, {
      serializers: {
        [ProtocolVersion.V1_0]: {
          serialize: () => {
            throw failure;
          },
        },
      },
      plugins: [{ name: 'push', onPushSent: (r) => void results.push(r) }],
    });

    await pushSender.send(makeStatusUpdate('t1'), context);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ error: failure, durationMs: 0, skipped: false });
    expect(results[0].request).toMatchObject({ taskId: 't1', url: 'https://hook.example/notify' });
  });

  it('times only the HTTP request, not beforePushSend', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    fetchMock.mockImplementation(async () => {
      now += 5;
      return httpResponse(200);
    });

    await sender({
      beforePushSend: () => {
        now += 1000;
      },
    }).send(makeStatusUpdate('t1'), context);

    expect(results[0].durationMs).toBe(5);
  });

  it('fails the delivery without sending when beforePushSend throws', async () => {
    const rejection = new Error('denied');

    await sender({
      beforePushSend: () => {
        throw rejection;
      },
    }).send(makeStatusUpdate('t1'), context);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ error: rejection, skipped: false });
  });

  it('gives the default sender built by DefaultRequestHandler its push hooks', async () => {
    const executor = new MockAgentExecutor();
    executor.execute.mockImplementation(fakeTaskExecute);
    // The handler sends pushes without awaiting them, so wait for the hook itself.
    const firstPush = new Promise<PushResult>((resolve) => {
      const handler = new DefaultRequestHandler(
        { capabilities: { pushNotifications: true } } as AgentCard,
        new InMemoryTaskStore(),
        executor,
        undefined,
        store,
        undefined,
        undefined,
        undefined,
        { plugins: [{ name: 'push', onPushSent: resolve }] }
      );
      void handler.sendMessage(
        {
          tenant: '',
          message: { messageId: 'm1', role: Role.ROLE_USER, parts: [] } as unknown as Message,
          configuration: {
            taskPushNotificationConfig: makeConfig('https://hook.example/handler'),
            historyLength: 0,
            returnImmediately: false,
            acceptedOutputModes: [],
          },
          metadata: {},
        },
        context
      );
    });

    expect((await firstPush).request.url).toBe('https://hook.example/handler');
  });
});
