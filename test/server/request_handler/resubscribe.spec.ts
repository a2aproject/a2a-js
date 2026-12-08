import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';

import {
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  TaskStore,
} from '../../../src/server/index.js';
import {
  AgentCard,
  Role,
  StreamResponse,
  Task,
  TaskArtifactUpdateEvent,
  TaskState,
  TaskStatusUpdateEvent,
} from '../../../src/types/pb/a2a.js';
import { DefaultExecutionEventBusManager } from '../../../src/server/events/execution_event_bus_manager.js';
import { AgentEvent } from '../../../src/server/events/execution_event_bus.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { TaskNotFoundError, UnsupportedOperationError } from '../../../src/errors/index.js';
import { TERMINAL_STATE_LIST } from '../../../src/server/utils.js';
import { MockAgentExecutor } from '../mocks/agent-executor.mock.js';

// Resubscribe: non-terminal task without an active bus yields the
// stored snapshot (regression for the previous UnsupportedOperationError
// that broke reconnect after restart / pause / INPUT_REQUIRED). Mirrors
// a2a-go's distributedManager.Resubscribe.
describe('DefaultRequestHandler.resubscribe (§3.1.6)', () => {
  let handler: DefaultRequestHandler;
  let taskStore: TaskStore;
  let mockExecutor: MockAgentExecutor;
  let eventBusManager: DefaultExecutionEventBusManager;

  const agentCard: AgentCard = {
    name: 'Resubscribe Agent',
    description: 'Test agent for §3.1.6 resubscribe contract',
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
      pushNotifications: false,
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
    handler = new DefaultRequestHandler(agentCard, taskStore, mockExecutor, eventBusManager);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeTask = (
    id: string,
    state: TaskState = TaskState.TASK_STATE_WORKING,
    contextId = `ctx-${id}`
  ): Task => ({
    id,
    contextId,
    status: { state, message: undefined, timestamp: undefined },
    artifacts: [],
    history: [],
    metadata: {},
  });

  it('yields the Task snapshot and closes when no active event bus exists (server-restart scenario)', async () => {
    // Simulates the post-restart / executor-paused / INPUT_REQUIRED
    // bus-sleep scenarios: the task is persisted and non-terminal,
    // but the in-memory `eventBusManager` has nothing for this id.
    // Previously this raised `UnsupportedOperationError` and broke
    // reconnection; the contract is now to yield the snapshot and
    // close the stream cleanly.
    const taskId = 'task-restart';
    const persisted = makeTask(taskId, TaskState.TASK_STATE_WORKING);
    await taskStore.save(persisted, serverContext);

    // Sanity: no bus is registered for this task before resubscribe.
    expect(eventBusManager.getByTaskId(taskId, serverContext)).toBeUndefined();

    const events: StreamResponse[] = [];
    for await (const event of handler.resubscribe({ id: taskId, tenant: '' }, serverContext)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    const payload = events[0].payload as { $case: 'task'; value: Task };
    expect(payload.$case).toBe('task');
    expect(payload.value).toEqual(persisted);
  });

  it('yields the snapshot when bus is inactive even at INPUT_REQUIRED (post-bus-sleep reconnection)', async () => {
    // INPUT_REQUIRED is a non-terminal state that keeps the bus alive
    // across the original `_settleBus` call, but a long enough idle
    // window (or a different server instance) may have torn it down.
    // The snapshot path must work for INPUT_REQUIRED too — it's one
    // of the primary motivating scenarios for this fix.
    const taskId = 'task-input-required';
    const persisted = makeTask(taskId, TaskState.TASK_STATE_INPUT_REQUIRED);
    await taskStore.save(persisted, serverContext);

    const events: StreamResponse[] = [];
    for await (const event of handler.resubscribe({ id: taskId, tenant: '' }, serverContext)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    const payload = events[0].payload as { $case: 'task'; value: Task };
    expect(payload.value.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
  });

  it('still throws UnsupportedOperationError for terminal tasks', async () => {
    // Terminal tasks are explicitly unsubscribable — there will be no
    // further events to deliver, so a snapshot would mislead the caller
    // into waiting for a stream that will never produce more events.
    for (const state of TERMINAL_STATE_LIST) {
      const taskId = `task-terminal-${state}`;
      await taskStore.save(makeTask(taskId, state as TaskState), serverContext);

      const generator = handler.resubscribe({ id: taskId, tenant: '' }, serverContext);
      await expect(generator.next()).rejects.toThrow(UnsupportedOperationError);
    }
  });

  it('still throws TaskNotFoundError when the task id is unknown', async () => {
    // The new snapshot path is gated on a successful `taskStore.load` —
    // there is no snapshot to yield when the id is unknown, so the error
    // contract (TaskNotFoundError) is preserved.
    const generator = handler.resubscribe({ id: 'does-not-exist', tenant: '' }, serverContext);
    await expect(generator.next()).rejects.toThrow(TaskNotFoundError);
  });

  it('throws UnsupportedOperationError if the agent does not advertise streaming', async () => {
    // The capability gate at the top of `resubscribe` must still
    // short-circuit before we even look at the store — re-checked
    // here so the new snapshot path doesn't accidentally bypass it.
    const nonStreamingCard: AgentCard = {
      ...agentCard,
      capabilities: { ...agentCard.capabilities!, streaming: false },
    };
    const nonStreamingHandler = new DefaultRequestHandler(
      nonStreamingCard,
      taskStore,
      mockExecutor,
      eventBusManager
    );
    await taskStore.save(makeTask('any-task'), serverContext);

    const generator = nonStreamingHandler.resubscribe(
      { id: 'any-task', tenant: '' },
      serverContext
    );
    await expect(generator.next()).rejects.toThrow(UnsupportedOperationError);
  });

  it('yields the snapshot first and then forwards live bus events when a bus IS active', async () => {
    // Regression guard: the no-bus early-return must not short-circuit
    // the live-bus path. With an active bus, the snapshot is still
    // the first event and subsequent status updates flow through.
    const taskId = 'task-live-bus';
    const contextId = `ctx-${taskId}`;
    const persisted = makeTask(taskId, TaskState.TASK_STATE_WORKING, contextId);
    await taskStore.save(persisted, serverContext);

    const bus: ExecutionEventBus = eventBusManager.createOrGetByTaskId(taskId, serverContext);

    const generator = handler.resubscribe({ id: taskId, tenant: '' }, serverContext);
    const iterator = generator[Symbol.asyncIterator]();

    // Pull the snapshot first — must arrive before any live event is
    // published so the consumer always observes the
    // "Task-snapshot as first event" guarantee.
    const first = await iterator.next();
    expect(first.done).toBe(false);
    // The generator's declared return type is `void`, so the
    // `IteratorResult.value` union widens to `StreamResponse | void`
    // even after a `done: false` runtime check — narrow with an
    // explicit cast, matching the convention used elsewhere in this
    // suite (see `default_request_handler.spec.ts:1332`).
    const firstEvent = first.value as StreamResponse;
    const firstPayload = firstEvent.payload as { $case: 'task'; value: Task };
    expect(firstPayload.$case).toBe('task');
    expect(firstPayload.value.id).toBe(taskId);

    // Now publish a live status update and let the executor close
    // the bus so the generator can settle.
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_COMPLETED,
          message: undefined,
          timestamp: undefined,
        },
        metadata: {},
      })
    );
    bus.finished();

    const remaining: StreamResponse[] = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) {
      remaining.push(event);
    }

    expect(remaining).toHaveLength(1);
    const livePayload = remaining[0].payload as {
      $case: 'statusUpdate';
      value: TaskStatusUpdateEvent;
    };
    expect(livePayload.$case).toBe('statusUpdate');
    expect(livePayload.value.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it('yields server-stamped generation on live updates and full merged Task snapshots from the shared persistence drain', async () => {
    let liveBus!: ExecutionEventBus;
    let taskId = '';
    let contextId = '';
    let releaseExecutor!: () => void;
    const executorGate = new Promise<void>((resolve) => {
      releaseExecutor = resolve;
    });
    let initialTaskPersisted!: () => void;
    const initialTaskPersistedPromise = new Promise<void>((resolve) => {
      initialTaskPersisted = resolve;
    });

    const realSave = taskStore.save.bind(taskStore);
    vi.spyOn(taskStore, 'save').mockImplementation(async (task, context) => {
      await realSave(task, context);
      initialTaskPersisted();
    });

    mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
      liveBus = bus;
      taskId = requestContext.taskId;
      contextId = requestContext.contextId;
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [
            {
              artifactId: 'art-1',
              name: 'First',
              description: '',
              parts: [
                {
                  content: { $case: 'text', value: 'initial-artifact' },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: undefined,
                },
              ],
              metadata: {},
              extensions: [],
            },
          ],
          history: [],
          metadata: { seed: 'yes' },
        })
      );
      await executorGate;
    });

    const sending = handler.sendMessage(
      {
        message: {
          messageId: 'msg-resub-live',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'hello' },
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
        tenant: '',
        configuration: undefined,
        metadata: {},
      },
      serverContext
    );

    await initialTaskPersistedPromise;

    const iterator = handler
      .resubscribe({ id: taskId, tenant: '' }, serverContext)
      [Symbol.asyncIterator]();
    const openingFrame = await iterator.next();
    expect(openingFrame.done).toBe(false);
    const openingTask = (openingFrame.value as StreamResponse).payload as {
      $case: 'task';
      value: Task;
    };
    expect(openingTask.$case).toBe('task');
    // User message = 1, inline art-1 = 2 (bare SUBMITTED is not recorded on creation).
    expect(openingTask.value.generation).toBe(2);

    // 1. Unchanged Task echo must be suppressed by lastEmittedGeneration (S-3).
    liveBus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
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

    // 2. Executor-supplied generation (99) must be overwritten by server-stamped generation (3).
    liveBus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: undefined,
          timestamp: undefined,
        },
        metadata: {},
        generation: 99,
      })
    );

    // 3. Artifact update with undefined generation receives server-stamped generation (4).
    liveBus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: {
          artifactId: 'art-2',
          name: 'Second',
          description: '',
          parts: [
            {
              content: { $case: 'text', value: 'second-artifact' },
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

    // 4. Minimal live Task event yields the full merged Task snapshot (generation 5).
    liveBus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: undefined,
          timestamp: undefined,
        },
        artifacts: [],
        history: [],
        metadata: { extra: 'yes' },
      })
    );

    // 5. Terminal status update receives generation (6) and closes resubscribe.
    liveBus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_COMPLETED,
          message: undefined,
          timestamp: undefined,
        },
        metadata: {},
      })
    );
    releaseExecutor();

    const liveFrames: StreamResponse[] = [];
    for await (const streamEvent of { [Symbol.asyncIterator]: () => iterator }) {
      liveFrames.push(streamEvent);
    }
    await sending;

    expect(liveFrames).toHaveLength(4);
    expect(liveFrames.map((streamEvent) => streamEvent.payload?.$case)).toEqual([
      'statusUpdate',
      'artifactUpdate',
      'task',
      'statusUpdate',
    ]);

    const statusWorking = (
      liveFrames[0].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }
    ).value;
    expect(statusWorking.generation).toBe(3);

    const artifactFrame = (
      liveFrames[1].payload as { $case: 'artifactUpdate'; value: TaskArtifactUpdateEvent }
    ).value;
    expect(artifactFrame.generation).toBe(4);

    const mergedTaskFrame = (liveFrames[2].payload as { $case: 'task'; value: Task }).value;
    expect(mergedTaskFrame.generation).toBe(5);
    expect(mergedTaskFrame.history).toHaveLength(1);
    expect(mergedTaskFrame.artifacts?.map((artifact) => artifact.artifactId)).toEqual([
      'art-1',
      'art-2',
    ]);
    expect(mergedTaskFrame.metadata).toEqual({ seed: 'yes', extra: 'yes' });
    expect(mergedTaskFrame.timeline?.map((entry) => entry.generation)).toEqual([1, 3]);

    const statusCompleted = (
      liveFrames[3].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }
    ).value;
    expect(statusCompleted.generation).toBe(6);
  });
});
