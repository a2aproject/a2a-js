import { describe, it, beforeEach, expect } from 'vitest';

import {
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  TaskStore,
} from '../../../src/server/index.js';
import {
  AgentCard,
  Message,
  Role,
  SendMessageRequest,
  Task,
  TaskState,
} from '../../../src/types/pb/a2a.js';
import { DefaultExecutionEventBusManager } from '../../../src/server/events/execution_event_bus_manager.js';
import { AgentEvent } from '../../../src/server/events/execution_event_bus.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { RequestContext } from '../../../src/server/agent_execution/request_context.js';
import { MockAgentExecutor } from '../mocks/agent-executor.mock.js';

describe('DefaultRequestHandler interrupted Task events (issue #864)', () => {
  let handler: DefaultRequestHandler;
  let taskStore: TaskStore;
  let mockExecutor: MockAgentExecutor;
  let eventBusManager: DefaultExecutionEventBusManager;
  const serverContext = new ServerCallContext();

  const agentCard: AgentCard = {
    name: 'Clarifier Agent',
    description: 'Publishes interrupted states directly on Task events',
    version: '1.0.0',
    provider: undefined,
    documentationUrl: '',
    supportedInterfaces: [
      {
        url: 'http://localhost/a2a',
        protocolBinding: 'JSONRPC',
        tenant: '',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      extensions: [],
      streaming: true,
      pushNotifications: false,
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
    signatures: [],
  };

  beforeEach(() => {
    taskStore = new InMemoryTaskStore();
    mockExecutor = new MockAgentExecutor();
    eventBusManager = new DefaultExecutionEventBusManager();
    handler = new DefaultRequestHandler(agentCard, taskStore, mockExecutor, eventBusManager);
  });

  const makeRequest = (
    id: string,
    text: string,
    taskId = '',
    contextId = ''
  ): SendMessageRequest => {
    const message: Message = {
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
      taskId,
      contextId,
      extensions: [],
      metadata: {},
      referenceTaskIds: [],
    };
    return {
      message,
      tenant: '',
      configuration: undefined,
      metadata: {},
    };
  };

  const makeTask = (ctx: RequestContext, state: TaskState): Task => ({
    id: ctx.taskId,
    contextId: ctx.contextId,
    status: {
      state,
      message: undefined,
      timestamp: undefined,
    },
    artifacts: [],
    history: [ctx.userMessage],
    metadata: {},
  });

  const publishStatus = (bus: ExecutionEventBus, ctx: RequestContext, state: TaskState): void => {
    bus.publish(
      AgentEvent.statusUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        status: {
          state,
          message: undefined,
          timestamp: undefined,
        },
        metadata: {},
      })
    );
  };

  it('blocking sendMessage returns when the executor publishes a single INPUT_REQUIRED Task event', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_INPUT_REQUIRED)));
    });

    const result = (await handler.sendMessage(
      makeRequest('msg-input-task-1', 'book a flight'),
      serverContext
    )) as Task;

    expect(result.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(eventBusManager.getByTaskId(result.id, serverContext)).toBeDefined();
    const persisted = await taskStore.load(result.id, serverContext);
    expect(persisted?.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
  });

  it('sendMessageStream yields the single INPUT_REQUIRED Task event and closes while keeping the bus alive', async () => {
    let taskId = '';
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_INPUT_REQUIRED)));
    });

    const cases: string[] = [];
    for await (const event of handler.sendMessageStream(
      makeRequest('msg-input-stream-1', 'book a flight'),
      serverContext
    )) {
      cases.push(event.payload?.$case ?? '');
    }

    expect(cases).toEqual(['task']);
    expect(eventBusManager.getByTaskId(taskId, serverContext)).toBeDefined();
  });

  it('blocking follow-up turn republishing the loaded INPUT_REQUIRED Task still runs to completion', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      if (!ctx.task) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_INPUT_REQUIRED)));
        return;
      }
      bus.publish(AgentEvent.task(ctx.task));
      await new Promise<void>((resolve) => setImmediate(resolve));
      publishStatus(bus, ctx, TaskState.TASK_STATE_WORKING);
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-followup-1', 'book a flight'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);

    const second = (await handler.sendMessage(
      makeRequest('msg-followup-2', 'Paris', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeUndefined();
  });

  it('streaming follow-up turn republishing the loaded INPUT_REQUIRED Task emits updates through completion', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      if (!ctx.task) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_INPUT_REQUIRED)));
        return;
      }
      bus.publish(AgentEvent.task(ctx.task));
      await new Promise<void>((resolve) => setImmediate(resolve));
      publishStatus(bus, ctx, TaskState.TASK_STATE_WORKING);
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-stream-followup-1', 'book a flight'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);

    const observed: string[] = [];
    for await (const event of handler.sendMessageStream(
      makeRequest('msg-stream-followup-2', 'Paris', first.id, first.contextId),
      serverContext
    )) {
      if (event.payload?.$case === 'statusUpdate') {
        observed.push(`statusUpdate:${event.payload.value.status?.state}`);
      } else {
        observed.push(event.payload?.$case ?? '');
      }
    }

    expect(observed).toEqual([
      'task',
      `statusUpdate:${TaskState.TASK_STATE_WORKING}`,
      `statusUpdate:${TaskState.TASK_STATE_COMPLETED}`,
    ]);
  });

  it('blocking sendMessage returns a snapshot for a single AUTH_REQUIRED Task event and keeps draining', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
      await gate;
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const snapshot = (await handler.sendMessage(
      makeRequest('msg-auth-task-1', 'run protected tool'),
      serverContext
    )) as Task;

    expect(snapshot.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(eventBusManager.getByTaskId(snapshot.id, serverContext)).toBeDefined();

    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const persisted = await taskStore.load(snapshot.id, serverContext);
    expect(persisted?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(eventBusManager.getByTaskId(snapshot.id, serverContext)).toBeUndefined();
  });

  it('blocking sendMessage returns a snapshot when the executor returns immediately after an AUTH_REQUIRED Task event', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
    });

    const snapshot = (await handler.sendMessage(
      makeRequest('msg-auth-task-2', 'run protected tool'),
      serverContext
    )) as Task;

    expect(snapshot.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(eventBusManager.getByTaskId(snapshot.id, serverContext)).toBeDefined();
  });

  it('sendMessageStream stays open after a single AUTH_REQUIRED Task event until a terminal update arrives', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
      await gate;
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const stream = handler.sendMessageStream(
      makeRequest('msg-auth-stream-1', 'run protected tool'),
      serverContext
    );
    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value && first.value.payload?.$case).toBe('task');

    const pendingNext = stream.next();
    const raced = await Promise.race([
      pendingNext.then(() => 'settled'),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 50)),
    ]);
    expect(raced).toBe('open');

    releaseGate();
    const second = await pendingNext;
    expect(second.done).toBe(false);
    expect(second.value && second.value.payload?.$case).toBe('statusUpdate');
    const done = await stream.next();
    expect(done.done).toBe(true);
  });

  it('blocking follow-up to an AUTH_REQUIRED task waits for the turn when republishing the loaded task', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      if (!ctx.task) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_SUBMITTED)));
        publishStatus(bus, ctx, TaskState.TASK_STATE_AUTH_REQUIRED);
        return;
      }
      bus.publish(AgentEvent.task(ctx.task));
      await new Promise<void>((resolve) => setImmediate(resolve));
      publishStatus(bus, ctx, TaskState.TASK_STATE_WORKING);
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-auth-followup-1', 'sign in'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    const second = (await handler.sendMessage(
      makeRequest('msg-auth-followup-2', 'done signing in', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeUndefined();
  });

  it('blocking follow-up to an AUTH_REQUIRED task created via a single Task event waits for the turn', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      if (!ctx.task) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
        return;
      }
      bus.publish(AgentEvent.task(ctx.task));
      await new Promise<void>((resolve) => setImmediate(resolve));
      publishStatus(bus, ctx, TaskState.TASK_STATE_WORKING);
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-auth-single-followup-1', 'sign in'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    const second = (await handler.sendMessage(
      makeRequest('msg-auth-single-followup-2', 'done signing in', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeUndefined();
  });

  it('blocking follow-up to an AUTH_REQUIRED task still returns when settling in AUTH_REQUIRED via a Task event', async () => {
    let turn = 0;
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      turn += 1;
      if (turn <= 2) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
        return;
      }
      bus.publish(AgentEvent.task(ctx.task!));
      await new Promise<void>((resolve) => setImmediate(resolve));
      publishStatus(bus, ctx, TaskState.TASK_STATE_WORKING);
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-auth-retry-1', 'sign in'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    const second = (await handler.sendMessage(
      makeRequest('msg-auth-retry-2', 'still missing token', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(second.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeDefined();

    const third = (await handler.sendMessage(
      makeRequest('msg-auth-retry-3', 'now signed in', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(third.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeUndefined();
  });

  it('blocking follow-up to an AUTH_REQUIRED task returns immediately on an explicit AUTH_REQUIRED statusUpdate while parked', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      if (!ctx.task) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
        return;
      }
      bus.publish(AgentEvent.task(ctx.task));
      publishStatus(bus, ctx, TaskState.TASK_STATE_AUTH_REQUIRED);
      await gate;
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-auth-status-followup-1', 'sign in'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    const second = (await handler.sendMessage(
      makeRequest('msg-auth-status-followup-2', 'retry auth', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(second.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const persisted = await taskStore.load(first.id, serverContext);
    expect(persisted?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeUndefined();
  });

  it('blocking follow-up to an INPUT_REQUIRED task returns immediately when transitioning to AUTH_REQUIRED via a single Task event', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      if (!ctx.task) {
        bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_INPUT_REQUIRED)));
        return;
      }
      bus.publish(AgentEvent.task(makeTask(ctx, TaskState.TASK_STATE_AUTH_REQUIRED)));
      await gate;
      publishStatus(bus, ctx, TaskState.TASK_STATE_COMPLETED);
    });

    const first = (await handler.sendMessage(
      makeRequest('msg-input-to-auth-1', 'access repo'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);

    const second = (await handler.sendMessage(
      makeRequest('msg-input-to-auth-2', 'private-repo', first.id, first.contextId),
      serverContext
    )) as Task;
    expect(second.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);

    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const persisted = await taskStore.load(first.id, serverContext);
    expect(persisted?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(eventBusManager.getByTaskId(first.id, serverContext)).toBeUndefined();
  });
});
