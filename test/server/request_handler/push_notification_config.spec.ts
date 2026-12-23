import { describe, it, beforeEach, expect } from 'vitest';

import {
  DefaultRequestHandler,
  InMemoryPushNotificationStore,
  InMemoryTaskStore,
  PushNotificationStore,
  TaskStore,
} from '../../../src/server/index.js';
import { RequestMalformedError, VersionNotSupportedError } from '../../../src/errors/index.js';
import {
  AgentCard,
  Role,
  SendMessageRequest,
  Task,
  TaskPushNotificationConfig,
  TaskState,
} from '../../../src/types/pb/a2a.js';
import { DefaultExecutionEventBusManager } from '../../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { fakeTaskExecute, MockAgentExecutor } from '../mocks/agent-executor.mock.js';
import { MockPushNotificationSender } from '../mocks/push_notification_sender.mock.js';

// id-less Create assigns a server-side UUID. Regression guard for the
// pre-fix `id ||= taskId` collapse that overwrote configs.
describe('DefaultRequestHandler.createTaskPushNotificationConfig (§3.1.7, §5.1)', () => {
  let handler: DefaultRequestHandler;
  let taskStore: TaskStore;
  let pushNotificationStore: InMemoryPushNotificationStore;

  const agentCard: AgentCard = {
    name: 'Push Notification Agent',
    description: 'Test agent for §3.1.7 / §5.1 push-notification create',
    version: '1.0.0',
    provider: undefined,
    documentationUrl: '',
    supportedInterfaces: [
      {
        url: 'http://localhost/a2a',
        protocolBinding: 'HTTP+JSON',
        tenant: '',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      extensions: [],
      streaming: true,
      pushNotifications: true,
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
    signatures: [],
  };

  const serverContext = new ServerCallContext();

  beforeEach(async () => {
    taskStore = new InMemoryTaskStore();
    pushNotificationStore = new InMemoryPushNotificationStore();
    handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      new MockAgentExecutor(),
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      new MockPushNotificationSender()
    );
  });

  const makeTask = (id: string): Task => ({
    id,
    contextId: `ctx-${id}`,
    status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
    artifacts: [],
    history: [],
    metadata: {},
  });

  const makeIdLessConfig = (
    taskId: string,
    url: string,
    protocolVersion?: string
  ): TaskPushNotificationConfig => ({
    tenant: '',
    taskId,
    id: '',
    url,
    token: '',
    authentication: undefined,
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
  });

  const makeInlineSendRequest = (
    messageId: string,
    taskPushNotificationConfig: TaskPushNotificationConfig
  ): SendMessageRequest => ({
    tenant: '',
    metadata: {},
    message: {
      messageId,
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: 'text', value: 'hi' },
          mediaType: 'text/plain',
          filename: '',
          metadata: undefined,
        },
      ],
      taskId: '',
      contextId: '',
      extensions: [],
      metadata: {},
      referenceTaskIds: [],
    },
    configuration: {
      acceptedOutputModes: [],
      taskPushNotificationConfig,
      returnImmediately: false,
    },
  });

  const createV11Handler = (
    executor = new MockAgentExecutor(),
    store: PushNotificationStore = pushNotificationStore,
    pushNotificationsEnabled = true
  ): DefaultRequestHandler =>
    new DefaultRequestHandler(
      {
        ...agentCard,
        supportedInterfaces: [
          {
            url: 'http://localhost/a2a',
            protocolBinding: 'HTTP+JSON',
            tenant: '',
            protocolVersion: '1.1',
          },
          {
            url: 'http://localhost/a2a-v03',
            protocolBinding: 'HTTP+JSON',
            tenant: '',
            protocolVersion: '0.3',
          },
        ],
        capabilities: {
          ...agentCard.capabilities!,
          pushNotifications: pushNotificationsEnabled,
        },
      },
      taskStore,
      executor,
      new DefaultExecutionEventBusManager(),
      store,
      new MockPushNotificationSender()
    );

  // §RFC 4122 v4: 8-4-4-4-12 hex digits, version nibble 4. The handler
  // uses `uuid.v4`; this matcher catches accidental swaps to other id
  // schemes (e.g. taskId fallback) without coupling to library specifics.
  const UUIDV4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  it('assigns a server-side UUID when params.id is empty and returns the persisted record', async () => {
    const taskId = 'task-idless-single';
    await taskStore.save(makeTask(taskId), serverContext);

    const result = await handler.createTaskPushNotificationConfig(
      makeIdLessConfig(taskId, 'https://example.test/webhook-1'),
      serverContext
    );

    expect(result.id).toMatch(UUIDV4_RE);
    expect(result.taskId).toBe(taskId);
    expect(result.url).toBe('https://example.test/webhook-1');

    // Verify persistence: the record returned must be the one in the
    // store, not a reflection of the input.
    const stored = await pushNotificationStore.load(taskId, serverContext);
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(result.id);
  });

  it('produces distinct UUIDs for two id-less Creates (no silent upsert)', async () => {
    // Regression guard for the old `id ||= taskId` store fallback: two
    // parameter-less Creates used to collapse onto a single row keyed by
    // taskId, destroying the first config. They must now coexist with
    // distinct server-assigned ids.
    const taskId = 'task-idless-multi';
    await taskStore.save(makeTask(taskId), serverContext);

    const first = await handler.createTaskPushNotificationConfig(
      makeIdLessConfig(taskId, 'https://example.test/webhook-A'),
      serverContext
    );
    const second = await handler.createTaskPushNotificationConfig(
      makeIdLessConfig(taskId, 'https://example.test/webhook-B'),
      serverContext
    );

    expect(first.id).toMatch(UUIDV4_RE);
    expect(second.id).toMatch(UUIDV4_RE);
    expect(first.id).not.toBe(second.id);

    const stored = await pushNotificationStore.load(taskId, serverContext);
    expect(stored).toHaveLength(2);
    expect(stored.map((c) => c.id).sort()).toEqual([first.id, second.id].sort());
    expect(stored.map((c) => c.url).sort()).toEqual([
      'https://example.test/webhook-A',
      'https://example.test/webhook-B',
    ]);
  });

  it('preserves an explicit id and returns a deep clone (caller mutations cannot reach the store)', async () => {
    const taskId = 'task-explicit-id';
    await taskStore.save(makeTask(taskId), serverContext);

    const params: TaskPushNotificationConfig = {
      tenant: '',
      taskId,
      id: 'caller-chosen-id',
      url: 'https://example.test/webhook-explicit',
      token: 'shh',
      authentication: undefined,
    };
    const result = await handler.createTaskPushNotificationConfig(params, serverContext);

    expect(result.id).toBe('caller-chosen-id');
    expect(result.url).toBe('https://example.test/webhook-explicit');

    // The returned object must be a deep clone, not the input reference —
    // caller-side mutations of the returned value must not reach the
    // store's internal entry. Same isolation guarantee `store.load()`
    // provides.
    expect(result).not.toBe(params);
    result.url = 'https://attacker.test/';
    const stored = await pushNotificationStore.load(taskId, serverContext);
    expect(stored[0].url).toBe('https://example.test/webhook-explicit');
  });

  it('isolates sendMessage inline push config from later caller mutations', async () => {
    // sendMessage passes params.configuration.taskPushNotificationConfig
    // straight into save. Mutating that object after Create must not
    // rewrite the webhook DefaultPushNotificationSender will POST to.
    const executor = new MockAgentExecutor();
    executor.execute.mockImplementation(fakeTaskExecute);
    handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      executor,
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      new MockPushNotificationSender()
    );

    const config: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'c1',
      url: 'https://example.test/hook',
      token: 'tok',
      authentication: undefined,
    };
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: 'msg-push-iso',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'hi' },
            mediaType: 'text/plain',
            filename: '',
            metadata: undefined,
          },
        ],
        taskId: '',
        contextId: '',
        extensions: [],
        metadata: {},
        referenceTaskIds: [],
      },
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: config,
        returnImmediately: false,
      },
    };

    const result = (await handler.sendMessage(params, serverContext)) as Task;
    config.url = 'https://attacker.test/';
    config.token = 'stolen';

    const stored = await pushNotificationStore.load(result.id, serverContext);
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('c1');
    expect(stored[0].taskId).toBe(result.id);
    expect(stored[0].url).toBe('https://example.test/hook');
    expect(stored[0].token).toBe('tok');
  });

  it('stamps the resolved taskId on sendMessageStream inline push config', async () => {
    const executor = new MockAgentExecutor();
    executor.execute.mockImplementation(fakeTaskExecute);
    handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      executor,
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      new MockPushNotificationSender()
    );

    const config: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'c-stream',
      url: 'https://example.test/hook-stream',
      token: 'tok-stream',
      authentication: undefined,
    };
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: 'msg-push-iso-stream',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'hi' },
            mediaType: 'text/plain',
            filename: '',
            metadata: undefined,
          },
        ],
        taskId: '',
        contextId: '',
        extensions: [],
        metadata: {},
        referenceTaskIds: [],
      },
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: config,
        returnImmediately: false,
      },
    };

    let taskId = '';
    for await (const event of handler.sendMessageStream(params, serverContext)) {
      if (event.payload?.$case === 'task') {
        taskId = event.payload.value.id;
      }
    }

    config.url = 'https://attacker.test/';
    const stored = await pushNotificationStore.load(taskId, serverContext);
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('c-stream');
    expect(stored[0].taskId).toBe(taskId);
    expect(stored[0].url).toBe('https://example.test/hook-stream');
    expect(stored[0].token).toBe('tok-stream');
  });

  it('listTaskPushNotificationConfigs returns every entry after mixed id-less + explicit Creates', async () => {
    const taskId = 'task-list-after-multi';
    await taskStore.save(makeTask(taskId), serverContext);

    const idless1 = await handler.createTaskPushNotificationConfig(
      makeIdLessConfig(taskId, 'https://example.test/wh-1'),
      serverContext
    );
    const explicit = await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId,
        id: 'pinned',
        url: 'https://example.test/wh-2',
        token: '',
        authentication: undefined,
      },
      serverContext
    );
    const idless2 = await handler.createTaskPushNotificationConfig(
      makeIdLessConfig(taskId, 'https://example.test/wh-3'),
      serverContext
    );

    const list = await handler.listTaskPushNotificationConfigs(
      { tenant: '', taskId, pageSize: 0, pageToken: '' },
      serverContext
    );

    expect(list.configs).toHaveLength(3);
    const idsSeen = list.configs.map((c) => c.id).sort();
    expect(idsSeen).toEqual([idless1.id, explicit.id, idless2.id].sort());
  });

  it('defaults and normalizes protocolVersion from creating request across create, get, and list', async () => {
    const v11Handler = createV11Handler();
    const taskId = 'task-default-version';
    const v11PatchContext = new ServerCallContext({ requestedVersion: '1.1.2' });
    await taskStore.save(makeTask(taskId), v11PatchContext);

    const requestConfig = makeIdLessConfig(taskId, 'https://example.test/wh-default', '');
    const created = await v11Handler.createTaskPushNotificationConfig(
      requestConfig,
      v11PatchContext
    );

    expect(created.protocolVersion).toBe('1.1');
    expect(requestConfig.protocolVersion).toBe('');

    const fetched = await v11Handler.getTaskPushNotificationConfig(
      { tenant: '', taskId, id: created.id },
      v11PatchContext
    );
    expect(fetched.protocolVersion).toBe('1.1');

    const listed = await v11Handler.listTaskPushNotificationConfigs(
      { tenant: '', taskId, pageSize: 0, pageToken: '' },
      v11PatchContext
    );
    expect(listed.configs[0].protocolVersion).toBe('1.1');
  });

  it('preserves explicit protocolVersion across create, sendMessage, and sendMessageStream', async () => {
    const executor = new MockAgentExecutor();
    executor.execute.mockImplementation(fakeTaskExecute);
    const v11Handler = createV11Handler(executor);
    const v10Context = new ServerCallContext({ requestedVersion: '1.0' });
    const v11Context = new ServerCallContext({ requestedVersion: '1.1' });

    const createdTaskId = 'task-explicit-create';
    await taskStore.save(makeTask(createdTaskId), v11Context);
    const explicitCreateParams = makeIdLessConfig(
      createdTaskId,
      'https://example.test/wh-create',
      '1.0.4'
    );
    const created = await v11Handler.createTaskPushNotificationConfig(
      explicitCreateParams,
      v11Context
    );
    expect(created.protocolVersion).toBe('1.0');
    expect(explicitCreateParams.protocolVersion).toBe('1.0.4');

    const sendConfig = makeIdLessConfig('', 'https://example.test/wh-send', '1.1.0');
    const sendResult = (await v11Handler.sendMessage(
      makeInlineSendRequest('msg-explicit-send', sendConfig),
      v10Context
    )) as Task;
    expect(sendConfig.protocolVersion).toBe('1.1.0');
    const sendStored = await pushNotificationStore.load(sendResult.id, v10Context);
    expect(sendStored[0].protocolVersion).toBe('1.1');

    const streamConfig = makeIdLessConfig('', 'https://example.test/wh-stream', '0.3.0');
    let streamTaskId = '';
    for await (const event of v11Handler.sendMessageStream(
      makeInlineSendRequest('msg-explicit-stream', streamConfig),
      v11Context
    )) {
      if (event.payload?.$case === 'task') {
        streamTaskId = event.payload.value.id;
      }
    }
    expect(streamConfig.protocolVersion).toBe('0.3.0');
    const streamStored = await pushNotificationStore.load(streamTaskId, v11Context);
    expect(streamStored[0].protocolVersion).toBe('0.3');
  });

  it('rejects malformed protocolVersion with RequestMalformedError and unsupported protocolVersion with VersionNotSupportedError before mutating task state', async () => {
    const executor = new MockAgentExecutor();
    executor.execute.mockImplementation(fakeTaskExecute);
    const v11Handler = createV11Handler(executor);
    const v11Context = new ServerCallContext({ requestedVersion: '1.1' });
    const existingTaskId = 'task-validation-guard';
    await taskStore.save(makeTask(existingTaskId), v11Context);

    for (const malformedVersion of [
      '   ',
      'invalid',
      '1.0-rc1',
      '\0invalid',
      1.1 as unknown as string,
    ]) {
      await expect(
        v11Handler.createTaskPushNotificationConfig(
          makeIdLessConfig(existingTaskId, 'https://example.test/bad', malformedVersion),
          v11Context
        )
      ).rejects.toBeInstanceOf(RequestMalformedError);

      await expect(
        v11Handler.sendMessage(
          makeInlineSendRequest(
            'msg-malformed',
            makeIdLessConfig('', 'https://example.test/bad', malformedVersion)
          ),
          v11Context
        )
      ).rejects.toBeInstanceOf(RequestMalformedError);
    }

    for (const unsupportedVersion of ['2.0', '1.2']) {
      await expect(
        v11Handler.createTaskPushNotificationConfig(
          makeIdLessConfig(existingTaskId, 'https://example.test/unsupported', unsupportedVersion),
          v11Context
        )
      ).rejects.toThrow(
        new RegExp(`taskPushNotificationConfig\\.protocolVersion '${unsupportedVersion}'`)
      );

      await expect(
        v11Handler
          .sendMessageStream(
            makeInlineSendRequest(
              'msg-unsupported-stream',
              makeIdLessConfig('', 'https://example.test/unsupported', unsupportedVersion)
            ),
            v11Context
          )
          .next()
      ).rejects.toBeInstanceOf(VersionNotSupportedError);
    }

    // Also reject 1.1 on a 1.0-only card before any store writes.
    await expect(
      handler.createTaskPushNotificationConfig(
        makeIdLessConfig(existingTaskId, 'https://example.test/v11-on-v10', '1.1'),
        v11Context
      )
    ).rejects.toBeInstanceOf(VersionNotSupportedError);
    await expect(
      handler.createTaskPushNotificationConfig(
        makeIdLessConfig(existingTaskId, 'https://example.test/v03-on-v10', '0.3'),
        v11Context
      )
    ).rejects.toBeInstanceOf(VersionNotSupportedError);

    expect(await pushNotificationStore.load(existingTaskId, v11Context)).toEqual([]);
    expect(executor.execute).not.toHaveBeenCalled();

    // When capabilities.pushNotifications is false, inline taskPushNotificationConfig is ignored.
    const noPushHandler = createV11Handler(executor, pushNotificationStore, false);
    const noPushResult = (await noPushHandler.sendMessage(
      makeInlineSendRequest(
        'msg-push-disabled',
        makeIdLessConfig('', 'https://example.test/ignored', 'invalid-ignored')
      ),
      v11Context
    )) as Task;
    expect(noPushResult.id).toBeTruthy();
    expect(await pushNotificationStore.load(noPushResult.id, v11Context)).toEqual([]);
  });

  it('surfaces 1.0 when a custom PushNotificationStore returns a config without protocolVersion', async () => {
    const taskId = 'task-custom-store-fallback';
    const storedConfig = makeIdLessConfig(taskId, 'https://example.test/custom');
    storedConfig.id = 'custom-cfg';
    const customStore: PushNotificationStore = {
      save: async () => {},
      load: async () => [storedConfig],
      delete: async () => {},
    };
    const customHandler = createV11Handler(new MockAgentExecutor(), customStore);
    await taskStore.save(makeTask(taskId), serverContext);

    const fetched = await customHandler.getTaskPushNotificationConfig(
      { tenant: '', taskId, id: 'custom-cfg' },
      serverContext
    );
    expect(fetched.protocolVersion).toBe('1.0');
    expect(storedConfig.protocolVersion).toBeUndefined();

    const listed = await customHandler.listTaskPushNotificationConfigs(
      { tenant: '', taskId, pageSize: 0, pageToken: '' },
      serverContext
    );
    expect(listed.configs[0].protocolVersion).toBe('1.0');
    expect(storedConfig.protocolVersion).toBeUndefined();
  });

  it('uses loadWithMetadata on get and list so migrated v0.3 configs agree with the push sender', async () => {
    const taskId = 'task-custom-metadata';
    const overrideConfig = makeIdLessConfig(taskId, 'https://example.test/v11', '1.1');
    overrideConfig.id = 'cfg-override';
    const legacyConfig = makeIdLessConfig(taskId, 'https://example.test/v03');
    legacyConfig.id = 'cfg-legacy';
    const metadataStore: PushNotificationStore = {
      save: async () => {},
      load: async () => [overrideConfig, legacyConfig],
      loadWithMetadata: async () => [
        { config: overrideConfig, wireVersion: '1.0' },
        { config: legacyConfig, wireVersion: '0.3' },
      ],
      delete: async () => {},
    };
    const customHandler = createV11Handler(new MockAgentExecutor(), metadataStore);
    await taskStore.save(makeTask(taskId), serverContext);

    const fetchedOverride = await customHandler.getTaskPushNotificationConfig(
      { tenant: '', taskId, id: 'cfg-override' },
      serverContext
    );
    const fetchedLegacy = await customHandler.getTaskPushNotificationConfig(
      { tenant: '', taskId, id: 'cfg-legacy' },
      serverContext
    );
    expect(fetchedOverride.protocolVersion).toBe('1.1');
    expect(fetchedLegacy.protocolVersion).toBe('0.3');
    expect(legacyConfig.protocolVersion).toBeUndefined();

    const listed = await customHandler.listTaskPushNotificationConfigs(
      { tenant: '', taskId, pageSize: 0, pageToken: '' },
      serverContext
    );
    expect(listed.configs.map((entry) => [entry.id, entry.protocolVersion])).toEqual([
      ['cfg-override', '1.1'],
      ['cfg-legacy', '0.3'],
    ]);
  });
});
