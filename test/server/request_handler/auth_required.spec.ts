import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';

import {
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  InMemoryPushNotificationStore,
  TaskStore,
} from '../../../src/server/index.js';
import {
  AgentCard,
  Message,
  Role,
  SendMessageConfiguration,
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskState,
} from '../../../src/types/pb/a2a.js';
import { DefaultExecutionEventBusManager } from '../../../src/server/events/execution_event_bus_manager.js';
import { AgentEvent } from '../../../src/server/events/execution_event_bus.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { RequestContext } from '../../../src/server/agent_execution/request_context.js';
import { UnsupportedOperationError } from '../../../src/errors/index.js';
import type { A2APlugin, TaskEventInfo } from '../../../src/plugins/index.js';
import { MockAgentExecutor } from '../mocks/agent-executor.mock.js';
import { MockPushNotificationSender } from '../mocks/push_notification_sender.mock.js';
import { MockTaskStore } from '../mocks/task_store.mock.js';

// AUTH_REQUIRED lifecycle through DefaultRequestHandler.
// Mirrors Python's result_aggregator._continue_consuming and Go's
// taskupdate.Final parity tests.
describe('DefaultRequestHandler AUTH_REQUIRED lifecycle (§7.6.1)', () => {
  let handler: DefaultRequestHandler;
  let taskStore: TaskStore;
  let mockExecutor: MockAgentExecutor;
  let eventBusManager: DefaultExecutionEventBusManager;
  let pushNotificationSender: MockPushNotificationSender;
  let pushNotificationStore: InMemoryPushNotificationStore;

  const agentCard: AgentCard = {
    name: 'Auth Required Agent',
    description: 'Test agent for §7.6.1 lifecycle',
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

  beforeEach(() => {
    taskStore = new InMemoryTaskStore();
    mockExecutor = new MockAgentExecutor();
    eventBusManager = new DefaultExecutionEventBusManager();
    pushNotificationStore = new InMemoryPushNotificationStore();
    pushNotificationSender = new MockPushNotificationSender();
    handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      mockExecutor,
      eventBusManager,
      pushNotificationStore,
      pushNotificationSender
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeMessage = (id: string, text: string): Message => ({
    messageId: id,
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: 'text', value: text },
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
  });

  // Executor publishes Task + AUTH_REQUIRED then awaits release() before
  // calling onCredentials(bus). `executed` resolves when execute() returns
  // (i.e. after _settleBus). `ids` is populated once the executor enters.
  function mockAuthRequiredFlow(onCredentials: (bus: ExecutionEventBus) => void): {
    release: () => void;
    executed: Promise<void>;
    ids: { taskId: string; contextId: string };
  } {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let executedResolve!: () => void;
    const executed = new Promise<void>((resolve) => {
      executedResolve = resolve;
    });
    const ids = { taskId: '', contextId: '' };

    mockExecutor.execute.mockImplementation(async (ctx: RequestContext, bus: ExecutionEventBus) => {
      ids.taskId = ctx.taskId;
      ids.contextId = ctx.contextId;
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_AUTH_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      // Block until the test signals out-of-band credential arrival.
      await gate;
      onCredentials(bus);
      executedResolve();
    });

    return { release: releaseGate, executed, ids };
  }

  it('blocking sendMessage returns a snapshot at AUTH_REQUIRED without closing the bus', async () => {
    // Executor parks forever — release() is never called, so _settleBus
    // never runs and the bus must stay alive.
    const { ids } = mockAuthRequiredFlow(() => {
      throw new Error('post-credential code path should not run in this test');
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-1', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };
    const snapshot = (await handler.sendMessage(params, serverContext)) as Task;

    expect(snapshot.id).toBe(ids.taskId);
    expect(snapshot.status.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    expect(eventBusManager.getByTaskId(ids.taskId, serverContext)).toBeDefined();
  });

  it('background consumer persists post-AUTH_REQUIRED events into the task store', async () => {
    const { release, executed, ids } = mockAuthRequiredFlow((bus) => {
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ids.taskId,
          contextId: ids.contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId: ids.taskId,
          contextId: ids.contextId,
          artifact: {
            artifactId: 'artifact-after-auth',
            name: 'Result',
            description: 'Generated after credential injection',
            parts: [
              {
                content: { $case: 'text', value: 'authenticated content' },
                mediaType: 'text/plain',
                filename: '',
                metadata: undefined,
              },
            ],
            metadata: {},
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ids.taskId,
          contextId: ids.contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-2', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };
    const snapshot = (await handler.sendMessage(params, serverContext)) as Task;

    expect(snapshot.status.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(snapshot.artifacts ?? []).toHaveLength(0);

    release();
    await executed;
    // Yield twice so the background _processEvents promise advances past COMPLETED.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const persisted = await taskStore.load(ids.taskId, serverContext);
    expect(persisted).toBeDefined();
    expect(persisted!.contextId).toBe(ids.contextId);
    expect(persisted!.status.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(persisted!.artifacts ?? []).toHaveLength(1);
    expect(persisted!.artifacts![0].artifactId).toBe('artifact-after-auth');

    // Snapshot must not be mutated by the drain — _processEvents structuredClones.
    expect(snapshot.status.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(snapshot.artifacts ?? []).toHaveLength(0);
  });

  it('push notifications fire for events published after AUTH_REQUIRED', async () => {
    let observedTaskId = '';
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      observedTaskId = ctx.taskId;
      // Register the push config now that the taskId is known.
      await pushNotificationStore.save(ctx.taskId, serverContext, {
        tenant: '',
        taskId: ctx.taskId,
        id: 'cfg-1',
        url: 'http://example.com/notify',
        token: '',
        authentication: undefined,
      });

      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_AUTH_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      await gate;
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-3', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    await handler.sendMessage(params, serverContext);
    const sendsBeforeRelease = pushNotificationSender.send.mock.calls.length;

    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const sendsAfterRelease = pushNotificationSender.send.mock.calls.length;
    expect(sendsAfterRelease).toBeGreaterThan(sendsBeforeRelease);

    // The COMPLETED event reaches the sender as a raw statusUpdate; the
    // current full Task is forwarded as the third argument. Assert on the
    // forwarded Task rather than the stream payload's `$case`.
    const completedCalls = pushNotificationSender.send.mock.calls.filter((call) => {
      const task = call[2] as Task | undefined;
      return task?.status?.state === TaskState.TASK_STATE_COMPLETED;
    });
    expect(completedCalls.length).toBe(1);
    expect(observedTaskId).not.toBe('');
  });

  it('bus is closed once the executor reaches a terminal state after credential injection', async () => {
    const { release, executed, ids } = mockAuthRequiredFlow((bus) => {
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ids.taskId,
          contextId: ids.contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-4', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };
    const snapshot = (await handler.sendMessage(params, serverContext)) as Task;
    expect(snapshot.status.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(eventBusManager.getByTaskId(ids.taskId, serverContext)).toBeDefined();

    release();
    await executed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(eventBusManager.getByTaskId(ids.taskId, serverContext)).toBeUndefined();
  });

  it('AUTH_REQUIRED followed by INPUT_REQUIRED in the same execution: snapshot returned at AUTH_REQUIRED, drain stops at INPUT_REQUIRED (bus stays alive)', async () => {
    const { release, executed, ids } = mockAuthRequiredFlow((bus) => {
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ids.taskId,
          contextId: ids.contextId,
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-5', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };
    const snapshot = (await handler.sendMessage(params, serverContext)) as Task;
    expect(snapshot.status.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    release();
    await executed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const persisted = await taskStore.load(ids.taskId, serverContext);
    expect(persisted!.status.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    // INPUT_REQUIRED is interrupted — bus stays alive.
    expect(eventBusManager.getByTaskId(ids.taskId, serverContext)).toBeDefined();
  });

  it('non-blocking sendMessage is unaffected by AUTH_REQUIRED — returns the initial Task event immediately as before', async () => {
    // The snapshot path is blocking-only; non-blocking resolves on the first Task event.
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_AUTH_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      await gate;
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-6', 'kick off'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: {},
    };

    const result = (await handler.sendMessage(params, serverContext)) as Task;
    expect(result.status.state).toBe(TaskState.TASK_STATE_SUBMITTED);

    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('plain INPUT_REQUIRED flow is not affected by the new AUTH_REQUIRED handling (regression guard)', async () => {
    // authRequiredSnapshotResolver must not fire for INPUT_REQUIRED.
    let observedTaskId = '';

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      observedTaskId = ctx.taskId;
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-input-1', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    const result = (await handler.sendMessage(params, serverContext)) as Task;
    expect(result.status.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);

    expect(eventBusManager.getByTaskId(observedTaskId, serverContext)).toBeDefined();
  });

  it('post-AUTH_REQUIRED drain error persists a FAILED status update instead of throwing into the background', async () => {
    // Without firstResultRejector wired into blocking _processEvents,
    // _handleProcessingError would throw into the unattended drain,
    // hiding the failure and stranding the task at AUTH_REQUIRED.
    // The fix routes the error through ResultManager to persist FAILED.
    const failingStore = new MockTaskStore();
    const localBusManager = new DefaultExecutionEventBusManager();
    const localHandler = new DefaultRequestHandler(
      agentCard,
      failingStore,
      mockExecutor,
      localBusManager,
      pushNotificationStore,
      pushNotificationSender
    );

    const errorMessage = 'Simulated store failure on COMPLETED save';
    let savedFailed: Task | undefined;
    const taskByState = new Map<TaskState, Task>();
    failingStore.save.mockImplementation(async (task: Task) => {
      // Fail only on the post-snapshot publish.
      if (task.status.state === TaskState.TASK_STATE_COMPLETED) {
        throw new Error(errorMessage);
      }
      if (task.status.state === TaskState.TASK_STATE_FAILED) {
        savedFailed = task;
      }
      taskByState.set(task.status.state, task);
    });
    failingStore.load.mockImplementation(async (id: string) => {
      // Match InMemoryTaskStore semantics: load returns deep copies so
      // the ResultManager's in-place edits cannot leak into storage.
      for (const t of [...taskByState.values()].reverse()) {
        if (t.id === id) return structuredClone(t);
      }
      return undefined;
    });

    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));
    const ids = { taskId: '', contextId: '' };

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      ids.taskId = ctx.taskId;
      ids.contextId = ctx.contextId;
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_AUTH_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      await gate;
      // Triggers the rigged store failure inside the drain.
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
    });

    const params: SendMessageRequest = {
      message: makeMessage('msg-auth-7', 'kick off'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    // Snapshot resolves first; post-snapshot failure must not surface here.
    const snapshot = (await localHandler.sendMessage(params, serverContext)) as Task;
    expect(snapshot.status.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(savedFailed).toBeDefined();
    expect(savedFailed!.id).toBe(ids.taskId);
    expect(savedFailed!.status.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(savedFailed!.status.message?.role).toBe(Role.ROLE_AGENT);
    expect(
      (savedFailed!.status.message?.parts[0].content as { $case: 'text'; value: string }).value
    ).toContain(errorMessage);
  });

  const makeTaskEvent = (
    taskId: string,
    contextId: string,
    state: TaskState = TaskState.TASK_STATE_SUBMITTED
  ) =>
    AgentEvent.task({
      id: taskId,
      contextId,
      status: { state, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [],
      metadata: {},
    });

  const makeStatusEvent = (taskId: string, contextId: string, state: TaskState) =>
    AgentEvent.statusUpdate({
      taskId,
      contextId,
      status: { state, message: undefined, timestamp: undefined },
      metadata: {},
    });

  const makeArtifactEvent = (
    taskId: string,
    contextId: string,
    artifactId: string,
    text: string,
    append: boolean,
    lastChunk: boolean
  ) =>
    AgentEvent.artifactUpdate({
      taskId,
      contextId,
      artifact: {
        artifactId,
        name: artifactId,
        description: '',
        parts: [
          {
            content: { $case: 'text', value: text },
            mediaType: 'text/plain',
            filename: '',
            metadata: undefined,
          },
        ],
        metadata: {},
        extensions: [],
      },
      append,
      lastChunk,
      metadata: {},
    });

  const makeDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
      resolve = resolvePromise;
    });
    return { promise, resolve };
  };

  const makePushConfig = (configId: string): SendMessageConfiguration => ({
    acceptedOutputModes: [],
    returnImmediately: false,
    taskPushNotificationConfig: {
      id: configId,
      taskId: '',
      tenant: '',
      url: 'http://example.com/hook',
      token: '',
      authentication: undefined,
    },
  });

  it('reuses the active persistence drain on follow-up sendMessage after AUTH_REQUIRED without double-incrementing generation, timeline, artifacts, or push notifications', async () => {
    const taskEvents: TaskEventInfo[] = [];
    const plugin: A2APlugin = {
      name: 'task-event-recorder',
      onTaskEvent: (info) => {
        taskEvents.push(info);
      },
    };
    const localHandler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      mockExecutor,
      eventBusManager,
      pushNotificationStore,
      pushNotificationSender,
      undefined,
      undefined,
      { plugins: [plugin] }
    );

    let turnNumber = 0;
    let firstTurnIds = { taskId: '', contextId: '' };
    mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
      turnNumber += 1;
      if (turnNumber === 1) {
        firstTurnIds = { taskId: requestContext.taskId, contextId: requestContext.contextId };
        bus.publish(makeTaskEvent(requestContext.taskId, requestContext.contextId));
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_AUTH_REQUIRED
          )
        );
        return;
      }

      bus.publish(
        makeArtifactEvent(
          requestContext.taskId,
          requestContext.contextId,
          'art-1',
          'A',
          false,
          false
        )
      );
      bus.publish(
        makeArtifactEvent(requestContext.taskId, requestContext.contextId, 'art-1', 'B', true, true)
      );
      // Ignored unpersisted update must neither persist nor trigger push notifications.
      bus.publish(
        makeArtifactEvent(
          'unknown-task-id',
          requestContext.contextId,
          'ignored-artifact',
          'ignored',
          false,
          true
        )
      );
      bus.publish(
        makeStatusEvent(
          requestContext.taskId,
          requestContext.contextId,
          TaskState.TASK_STATE_WORKING
        )
      );
      bus.publish(
        makeStatusEvent(
          requestContext.taskId,
          requestContext.contextId,
          TaskState.TASK_STATE_COMPLETED
        )
      );
    });

    const initialSnapshot = (await localHandler.sendMessage(
      {
        message: makeMessage('msg-ac1-1', 'start'),
        tenant: '',
        configuration: makePushConfig('cfg-ac1'),
        metadata: {},
      },
      serverContext
    )) as Task;

    expect(initialSnapshot.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(initialSnapshot.generation).toBe(2);

    const followUpMessage = makeMessage('msg-ac1-2', 'provide auth');
    followUpMessage.taskId = firstTurnIds.taskId;
    followUpMessage.contextId = firstTurnIds.contextId;

    const finalTask = (await localHandler.sendMessage(
      { message: followUpMessage, tenant: '', configuration: undefined, metadata: {} },
      serverContext
    )) as Task;

    // 7 writes: Task(SUBMITTED)=1, AUTH_REQUIRED=2, follow-up message=3,
    // artifact A=4, append B=5, WORKING=6, COMPLETED=7.
    expect(finalTask.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(finalTask.generation).toBe(7);
    expect(finalTask.artifacts).toHaveLength(1);
    const mergedArtifactText = (finalTask.artifacts?.[0].parts ?? [])
      .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
      .join('');
    expect(mergedArtifactText).toBe('AB');
    expect(finalTask.timeline?.map((entry) => entry.generation)).toEqual([1, 2, 3, 6, 7]);
    expect(taskEvents).toHaveLength(7);
    expect(pushNotificationSender.send).toHaveBeenCalledTimes(6);
  });

  it('keeps StreamPattern starting at UNDETERMINED on continuation sendMessageStream', async () => {
    mockExecutor.execute
      .mockImplementationOnce(async (requestContext, bus) => {
        bus.publish(makeTaskEvent(requestContext.taskId, requestContext.contextId));
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_AUTH_REQUIRED
          )
        );
      })
      .mockImplementationOnce(async (requestContext, bus) => {
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_COMPLETED
          )
        );
      });

    const firstSnapshot = (await handler.sendMessage(
      {
        message: makeMessage('msg-undetermined-1', 'start'),
        tenant: '',
        configuration: undefined,
        metadata: {},
      },
      serverContext
    )) as Task;

    const badContinuation = makeMessage('msg-undetermined-2', 'continue without task');
    badContinuation.taskId = firstSnapshot.id;
    badContinuation.contextId = firstSnapshot.contextId;

    await expect(
      handler
        .sendMessageStream(
          { message: badContinuation, tenant: '', configuration: undefined, metadata: {} },
          serverContext
        )
        .next()
    ).rejects.toThrow(UnsupportedOperationError);
  });

  it('reuses the active persistence drain on continuation sendMessageStream and isolates historyLength trimming', async () => {
    mockExecutor.execute
      .mockImplementationOnce(async (requestContext, bus) => {
        bus.publish(makeTaskEvent(requestContext.taskId, requestContext.contextId));
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_AUTH_REQUIRED
          )
        );
      })
      .mockImplementationOnce(async (requestContext, bus) => {
        bus.publish(
          makeTaskEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_WORKING
          )
        );
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_COMPLETED
          )
        );
      });

    const ownedAuthSnapshot = (await handler.sendMessage(
      {
        message: makeMessage('msg-stream-cont-1', 'start'),
        tenant: '',
        configuration: makePushConfig('cfg-stream-cont'),
        metadata: {},
      },
      serverContext
    )) as Task;

    const continuationMessage = makeMessage('msg-stream-cont-2', 'continue with task');
    continuationMessage.taskId = ownedAuthSnapshot.id;
    continuationMessage.contextId = ownedAuthSnapshot.contextId;

    const streamedEvents: StreamResponse[] = [];
    for await (const streamEvent of handler.sendMessageStream(
      {
        message: continuationMessage,
        tenant: '',
        configuration: {
          acceptedOutputModes: [],
          returnImmediately: false,
          historyLength: 0,
          taskPushNotificationConfig: undefined,
        },
        metadata: {},
      },
      serverContext
    )) {
      streamedEvents.push(streamEvent);
    }

    expect(streamedEvents).toHaveLength(2);
    const yieldedTask = (streamedEvents[0].payload as { $case: 'task'; value: Task }).value;
    expect(yieldedTask.history).toEqual([]);
    expect(yieldedTask.generation).toBe(4);
    expect(
      (streamedEvents[1].payload as { $case: 'statusUpdate'; value: { generation?: number } }).value
        .generation
    ).toBe(5);

    // The continuation's push is trimmed like its own stream; the store keeps everything.
    const continuationTaskPush = pushNotificationSender.send.mock.calls[2][0] as StreamResponse;
    expect((continuationTaskPush.payload as { $case: 'task'; value: Task }).value.history).toEqual(
      []
    );

    const persisted = await taskStore.load(ownedAuthSnapshot.id, serverContext);
    expect(persisted?.history).toHaveLength(2);
    expect(persisted?.generation).toBe(5);
  });

  it('shares one drain and keeps the bus open across overlapping concurrent executions until the last executor settles', async () => {
    const firstExecutorGate = makeDeferred();
    const firstTurnAuthObserved = makeDeferred();
    const firstExecutorDone = makeDeferred();
    const secondExecutorEntered = makeDeferred();
    const secondExecutorGate = makeDeferred();

    let callIndex = 0;
    let sharedTaskId = '';
    let sharedContextId = '';
    mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
      callIndex += 1;
      if (callIndex === 1) {
        sharedTaskId = requestContext.taskId;
        sharedContextId = requestContext.contextId;
        bus.publish(makeTaskEvent(sharedTaskId, sharedContextId));
        bus.publish(
          makeStatusEvent(sharedTaskId, sharedContextId, TaskState.TASK_STATE_AUTH_REQUIRED)
        );
        await firstExecutorGate.promise;
        // Return in WORKING while sibling #2 is still running.
        bus.publish(makeStatusEvent(sharedTaskId, sharedContextId, TaskState.TASK_STATE_WORKING));
        firstExecutorDone.resolve();
        return;
      }

      bus.publish(
        makeTaskEvent(requestContext.taskId, requestContext.contextId, TaskState.TASK_STATE_WORKING)
      );
      secondExecutorEntered.resolve();
      await secondExecutorGate.promise;
      bus.publish(
        makeStatusEvent(
          requestContext.taskId,
          requestContext.contextId,
          TaskState.TASK_STATE_COMPLETED
        )
      );
    });

    const streamOnePromise = (async () => {
      try {
        for await (const streamEvent of handler.sendMessageStream(
          {
            message: makeMessage('msg-overlap-1', 'first'),
            tenant: '',
            configuration: undefined,
            metadata: {},
          },
          serverContext
        )) {
          if (
            streamEvent.payload?.$case === 'statusUpdate' &&
            streamEvent.payload.value.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED
          ) {
            firstTurnAuthObserved.resolve();
          }
        }
      } catch {
        // Stream #1 may observe a Task-in-TASK_LIFECYCLE error when Turn 2 leads with Task;
        // the shared drain and stream #2 must stay unaffected.
      }
    })();

    await firstTurnAuthObserved.promise;

    const continuationMessage = makeMessage('msg-overlap-2', 'second');
    continuationMessage.taskId = sharedTaskId;
    continuationMessage.contextId = sharedContextId;
    const streamTwoEvents: StreamResponse[] = [];
    const streamTwoPromise = (async () => {
      for await (const streamEvent of handler.sendMessageStream(
        { message: continuationMessage, tenant: '', configuration: undefined, metadata: {} },
        serverContext
      )) {
        streamTwoEvents.push(streamEvent);
      }
    })();

    await secondExecutorEntered.promise;

    // Wait deterministically for executor #1's WORKING status to persist and settle.
    const workingPersisted = makeDeferred();
    const realSave = taskStore.save.bind(taskStore);
    vi.spyOn(taskStore, 'save').mockImplementation(async (task, context) => {
      await realSave(task, context);
      if (task.generation === 5) {
        workingPersisted.resolve();
      }
    });

    firstExecutorGate.resolve();
    await firstExecutorDone.promise;
    await workingPersisted.promise;

    // Bus must remain open because executor #2 is still in flight.
    expect(eventBusManager.getByTaskId(sharedTaskId, serverContext)).toBeDefined();

    secondExecutorGate.resolve();
    await Promise.all([streamOnePromise, streamTwoPromise]);

    expect(streamTwoEvents.map((streamEvent) => streamEvent.payload?.$case)).toEqual([
      'task',
      'statusUpdate',
      'statusUpdate',
    ]);
    const stored = await taskStore.load(sharedTaskId, serverContext);
    expect(stored?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(stored?.generation).toBe(6);
    expect(eventBusManager.getByTaskId(sharedTaskId, serverContext)).toBeUndefined();
  });

  it('post-AUTH_REQUIRED drain error with an open resubscribe observer rejects resubscribe and still persists TASK_STATE_FAILED', async () => {
    const failingStore = new MockTaskStore();
    const localHandler = new DefaultRequestHandler(
      agentCard,
      failingStore,
      mockExecutor,
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      pushNotificationSender
    );

    const errorMessage = 'Simulated store failure with open resubscribe';
    const failedPersisted = makeDeferred();
    let savedFailed: Task | undefined;
    let latestStoredTask: Task | undefined;
    failingStore.save.mockImplementation(async (task: Task) => {
      if (task.status?.state === TaskState.TASK_STATE_COMPLETED) {
        throw new Error(errorMessage);
      }
      latestStoredTask = structuredClone(task);
      if (task.status?.state === TaskState.TASK_STATE_FAILED) {
        savedFailed = latestStoredTask;
        failedPersisted.resolve();
      }
    });
    failingStore.load.mockImplementation(async (id: string) =>
      latestStoredTask?.id === id ? structuredClone(latestStoredTask) : undefined
    );

    const gate = makeDeferred();
    const ids = { taskId: '', contextId: '' };
    mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
      ids.taskId = requestContext.taskId;
      ids.contextId = requestContext.contextId;
      bus.publish(makeTaskEvent(ids.taskId, ids.contextId));
      bus.publish(makeStatusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      await gate.promise;
      bus.publish(makeStatusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_COMPLETED));
    });

    const snapshot = (await localHandler.sendMessage(
      {
        message: makeMessage('msg-auth-resub-err', 'kick off'),
        tenant: '',
        configuration: undefined,
        metadata: {},
      },
      serverContext
    )) as Task;
    expect(snapshot.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    const resubscribeIterator = localHandler
      .resubscribe({ id: ids.taskId, tenant: '' }, serverContext)
      [Symbol.asyncIterator]();
    expect((await resubscribeIterator.next()).done).toBe(false);

    const nextLiveFramePromise = resubscribeIterator.next();
    gate.resolve();

    await expect(nextLiveFramePromise).rejects.toThrow(errorMessage);
    await failedPersisted.promise;
    expect(savedFailed?.status?.state).toBe(TaskState.TASK_STATE_FAILED);
  });
});
