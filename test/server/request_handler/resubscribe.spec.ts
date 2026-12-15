import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';

import {
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  TaskStore,
} from '../../../src/server/index.js';
import {
  AgentCard,
  ListTasksRequest,
  ListTasksResponse,
  Message,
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

  describe('with a request on this handler saving the events', () => {
    const userMessage = (messageId: string): Message => ({
      messageId,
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
    });

    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((resolvePromise) => {
        resolve = resolvePromise;
      });
      return { promise, resolve };
    };

    const statusEvent = (taskId: string, contextId: string, state: TaskState) =>
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: { state, message: undefined, timestamp: undefined },
        metadata: {},
      });

    const workingTask = (taskId: string, contextId: string) =>
      AgentEvent.task(makeTask(taskId, TaskState.TASK_STATE_WORKING, contextId));

    /**
     * Starts a blocking sendMessage whose executor publishes `first`, then
     * waits for `release` before running `rest`. Resolves once `first` is
     * saved, so a resubscriber attaches with `rest` still to come.
     */
    const startRun = async (
      runHandler: DefaultRequestHandler,
      store: TaskStore,
      first: (taskId: string, contextId: string) => ReturnType<typeof AgentEvent.task>,
      rest: (bus: ExecutionEventBus, taskId: string, contextId: string) => void
    ) => {
      const firstSaved = deferred();
      const release = deferred();
      const realSave = store.save.bind(store);
      vi.spyOn(store, 'save').mockImplementation(async (task, context) => {
        await realSave(task, context);
        firstSaved.resolve();
      });
      const ids = { taskId: '', contextId: '' };
      mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
        ids.taskId = requestContext.taskId;
        ids.contextId = requestContext.contextId;
        bus.publish(first(ids.taskId, ids.contextId));
        await release.promise;
        rest(bus, ids.taskId, ids.contextId);
      });
      const sending = runHandler.sendMessage(
        { message: userMessage('msg-resub'), tenant: '', configuration: undefined, metadata: {} },
        serverContext
      );
      await firstSaved.promise;
      return { ids, sending, release: release.resolve };
    };

    const collect = async (stream: AsyncGenerator<StreamResponse>) => {
      const frames: StreamResponse[] = [];
      for await (const frame of stream) {
        frames.push(frame);
      }
      return frames;
    };

    const frameGeneration = (frame: StreamResponse) =>
      frame.payload?.$case === 'task' ||
      frame.payload?.$case === 'statusUpdate' ||
      frame.payload?.$case === 'artifactUpdate'
        ? frame.payload.value.generation
        : undefined;

    it('delivers the saved events with server-assigned generation and the merged Task', async () => {
      const { ids, sending, release } = await startRun(
        handler,
        taskStore,
        (taskId, contextId) =>
          AgentEvent.task({
            ...makeTask(taskId, TaskState.TASK_STATE_WORKING, contextId),
            metadata: { seed: 'yes' },
          }),
        (bus, taskId, contextId) => {
          // Executor-supplied generation is replaced by the server's.
          bus.publish(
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
          bus.publish(
            AgentEvent.artifactUpdate({
              taskId,
              contextId,
              artifact: {
                artifactId: 'art-1',
                name: 'Output',
                description: '',
                parts: [
                  {
                    content: { $case: 'text', value: 'result' },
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
          // A Task carrying only new metadata arrives as the full merged Task.
          bus.publish(
            AgentEvent.task({
              ...makeTask(taskId, TaskState.TASK_STATE_WORKING, contextId),
              metadata: { extra: 'yes' },
            })
          );
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_COMPLETED));
        }
      );

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      release();
      const frames = await collect(resubscribe);
      await sending;

      const snapshotGeneration = frameGeneration(snapshot)!;
      expect(frames.map((frame) => frame.payload?.$case)).toEqual([
        'statusUpdate',
        'artifactUpdate',
        'task',
        'statusUpdate',
      ]);
      expect(frames.map(frameGeneration)).toEqual([
        snapshotGeneration + 1,
        snapshotGeneration + 2,
        snapshotGeneration + 3,
        snapshotGeneration + 4,
      ]);
      const artifactFrame = frames[1].payload!.value as TaskArtifactUpdateEvent;
      expect(artifactFrame.artifact?.startGeneration).toBe(snapshotGeneration + 2);
      const mergedTask = frames[2].payload!.value as Task;
      expect(mergedTask.metadata).toEqual({ seed: 'yes', extra: 'yes' });
      expect(mergedTask.artifacts?.map((artifact) => artifact.artifactId)).toEqual(['art-1']);
      expect(mergedTask.history).toHaveLength(1);
    });

    it('skips an unchanged Task echo instead of repeating its generation', async () => {
      const { ids, sending, release } = await startRun(
        handler,
        taskStore,
        workingTask,
        (bus, taskId, contextId) => {
          bus.publish(workingTask(taskId, contextId));
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_COMPLETED));
        }
      );

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      release();
      const frames = await collect(resubscribe);
      await sending;

      expect(frames.map((frame) => frame.payload?.$case)).toEqual(['statusUpdate']);
      expect(frameGeneration(frames[0])).toBe(frameGeneration(snapshot)! + 1);
    });

    it('delivers every frame from a store that does not keep generation', async () => {
      const generationDroppingStore = new GenerationDroppingTaskStore();
      const localHandler = new DefaultRequestHandler(
        agentCard,
        generationDroppingStore,
        mockExecutor,
        new DefaultExecutionEventBusManager()
      );
      const { ids, sending, release } = await startRun(
        localHandler,
        generationDroppingStore,
        workingTask,
        (bus, taskId, contextId) => {
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_WORKING));
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_COMPLETED));
        }
      );

      const resubscribe = localHandler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      await resubscribe.next();
      release();
      const frames = await collect(resubscribe);
      await sending;

      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_COMPLETED]);
    });

    it('delivers each frame as it was when the store returns its own objects', async () => {
      const liveObjectStore = new LiveObjectTaskStore();
      const localHandler = new DefaultRequestHandler(
        agentCard,
        liveObjectStore,
        mockExecutor,
        new DefaultExecutionEventBusManager()
      );
      const { ids, sending, release } = await startRun(
        localHandler,
        liveObjectStore,
        (taskId, contextId) =>
          AgentEvent.task(makeTask(taskId, TaskState.TASK_STATE_SUBMITTED, contextId)),
        (bus, taskId, contextId) => {
          bus.publish(workingTask(taskId, contextId));
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_COMPLETED));
        }
      );

      const resubscribe = localHandler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      release();
      await sending;
      // Read only after the task completed, so any shared object has already changed.
      const frames = await collect(resubscribe);

      expect((snapshot.payload!.value as Task).status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
      expect(
        frames.map((frame) => [
          frame.payload?.$case,
          (frame.payload!.value as Task | TaskStatusUpdateEvent).status?.state,
        ])
      ).toEqual([
        ['task', TaskState.TASK_STATE_WORKING],
        ['statusUpdate', TaskState.TASK_STATE_COMPLETED],
      ]);
    });

    it('delivers an event still being saved when the executor returns', async () => {
      const workingSaving = deferred();
      const saveGate = deferred();
      const realSave = taskStore.save.bind(taskStore);
      vi.spyOn(taskStore, 'save').mockImplementation(async (task, context) => {
        await realSave(task, context);
        if (task.history?.length && task.status?.state === TaskState.TASK_STATE_WORKING) {
          workingSaving.resolve();
          await saveGate.promise;
        }
      });
      const ids = { taskId: '', contextId: '' };
      const publishWorking = deferred();
      mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
        ids.taskId = requestContext.taskId;
        ids.contextId = requestContext.contextId;
        bus.publish(
          AgentEvent.task(makeTask(ids.taskId, TaskState.TASK_STATE_SUBMITTED, ids.contextId))
        );
        await publishWorking.promise;
        // WORKING isn't a stop event; returning now makes the handler finish the bus.
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_WORKING));
      });
      const sending = handler.sendMessage(
        { message: userMessage('msg-finish'), tenant: '', configuration: undefined, metadata: {} },
        serverContext
      );
      await vi.waitFor(async () =>
        expect(await taskStore.load(ids.taskId, serverContext)).toBeDefined()
      );

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      publishWorking.resolve();
      await workingSaving.promise;
      // Let the executor return so the bus finishes while WORKING is still saving.
      await new Promise<void>((resolve) => setImmediate(resolve));
      saveGate.resolve();
      const frames = await collect(resubscribe);
      await sending;

      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_WORKING]);
      expect(frameGeneration(frames[0])).toBe(frameGeneration(snapshot)! + 1);
    });

    it('delivers an event as published when saving it fails', async () => {
      const { ids, sending, release } = await startRun(
        handler,
        taskStore,
        workingTask,
        (bus, taskId, contextId) => {
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
        }
      );
      vi.mocked(taskStore.save).mockRejectedValue(new Error('store unavailable'));

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      await resubscribe.next();
      // Attach before the save fails, so the rejection always has a handler.
      const sendFails = expect(sending).rejects.toThrow('store unavailable');
      release();
      const frames = await collect(resubscribe);
      await sendFails;

      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_INPUT_REQUIRED]);
      expect(frameGeneration(frames[0])).toBeUndefined();
    });

    it('never saves an event itself', async () => {
      const { ids, sending, release } = await startRun(
        handler,
        taskStore,
        workingTask,
        (bus, taskId, contextId) => {
          bus.publish(statusEvent(taskId, contextId, TaskState.TASK_STATE_COMPLETED));
        }
      );
      const saveSpy = vi.mocked(taskStore.save);
      const savesBefore = saveSpy.mock.calls.length;

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      await resubscribe.next();
      release();
      await collect(resubscribe);
      await sending;

      // Only the running request saves COMPLETED.
      expect(saveSpy.mock.calls.length - savesBefore).toBe(1);
    });

    it('delivers an in-flight non-terminal event published before resubscribe attaches', async () => {
      const submittedSaved = deferred();
      const workingSaveEntered = deferred();
      const releaseWorkingSave = deferred();
      const workingSaved = deferred();
      const publishWorking = deferred();
      const publishCompleted = deferred();
      const finish = deferred();

      let saveCount = 0;
      const realSave = taskStore.save.bind(taskStore);
      vi.spyOn(taskStore, 'save').mockImplementation(async (task, context) => {
        saveCount++;
        if (saveCount === 2) {
          workingSaveEntered.resolve();
          await releaseWorkingSave.promise;
        }
        await realSave(task, context);
        if (saveCount === 1) {
          submittedSaved.resolve();
        } else if (saveCount === 2) {
          workingSaved.resolve();
        }
      });

      const ids = { taskId: '', contextId: '' };
      mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
        ids.taskId = requestContext.taskId;
        ids.contextId = requestContext.contextId;
        bus.publish(
          AgentEvent.task(makeTask(ids.taskId, TaskState.TASK_STATE_SUBMITTED, ids.contextId))
        );
        await publishWorking.promise;
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_WORKING));
        await publishCompleted.promise;
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_COMPLETED));
        await finish.promise;
      });

      const sending = collect(
        handler.sendMessageStream(
          {
            message: userMessage('msg-inflight-working'),
            tenant: '',
            configuration: undefined,
            metadata: {},
          },
          serverContext
        )
      );
      await submittedSaved.promise;

      publishWorking.resolve();
      await workingSaveEntered.promise;

      // Attach resubscribe while WORKING is mid-save, so the snapshot is still SUBMITTED.
      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      expect((snapshot.payload!.value as Task).status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);

      const remaining = collect(resubscribe);
      releaseWorkingSave.resolve();
      await workingSaved.promise;
      publishCompleted.resolve();
      finish.resolve();

      const frames = await remaining;
      await sending;

      const snapshotGeneration = frameGeneration(snapshot)!;
      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_COMPLETED]);
      expect(frames.map(frameGeneration)).toEqual([snapshotGeneration + 1, snapshotGeneration + 2]);
    });

    it('delivers an in-flight terminal event published before resubscribe attaches and ends the stream', async () => {
      const submittedSaved = deferred();
      const completedSaveEntered = deferred();
      const releaseCompletedSave = deferred();
      const publishCompleted = deferred();
      const finish = deferred();

      let saveCount = 0;
      const realSave = taskStore.save.bind(taskStore);
      vi.spyOn(taskStore, 'save').mockImplementation(async (task, context) => {
        saveCount++;
        if (saveCount === 2) {
          completedSaveEntered.resolve();
          await releaseCompletedSave.promise;
        }
        await realSave(task, context);
        if (saveCount === 1) {
          submittedSaved.resolve();
        }
      });

      const ids = { taskId: '', contextId: '' };
      mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
        ids.taskId = requestContext.taskId;
        ids.contextId = requestContext.contextId;
        bus.publish(
          AgentEvent.task(makeTask(ids.taskId, TaskState.TASK_STATE_SUBMITTED, ids.contextId))
        );
        await publishCompleted.promise;
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_COMPLETED));
        // Keep the executor open so the bus stays registered until after resubscribe closes.
        await finish.promise;
      });

      const sending = collect(
        handler.sendMessageStream(
          {
            message: userMessage('msg-inflight-completed'),
            tenant: '',
            configuration: undefined,
            metadata: {},
          },
          serverContext
        )
      );
      await submittedSaved.promise;

      publishCompleted.resolve();
      await completedSaveEntered.promise;

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      expect((snapshot.payload!.value as Task).status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);

      const remaining = collect(resubscribe);
      releaseCompletedSave.resolve();

      // Must deliver COMPLETED and end the stream even while the executor is still running.
      const frames = await remaining;
      finish.resolve();
      await sending;

      const snapshotGeneration = frameGeneration(snapshot)!;
      expect((await taskStore.load(ids.taskId, serverContext))?.status?.state).toBe(
        TaskState.TASK_STATE_COMPLETED
      );
      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_COMPLETED]);
      expect(frames.map(frameGeneration)).toEqual([snapshotGeneration + 1]);
    });

    it('does not close the stream when a pre-attach stop event is already reflected in the snapshot', async () => {
      const inputRequiredStored = deferred();
      const releaseInputRequiredSave = deferred();
      const realSave = taskStore.save.bind(taskStore);
      let saveCount = 0;
      vi.spyOn(taskStore, 'save').mockImplementation(async (task, context) => {
        saveCount++;
        await realSave(task, context);
        if (saveCount === 2) {
          // Persisted before resubscribe loads the snapshot, while _reportSaved waits.
          inputRequiredStored.resolve();
          await releaseInputRequiredSave.promise;
        }
      });

      const ids = { taskId: '', contextId: '' };
      let turn = 0;
      mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
        turn++;
        if (turn === 1) {
          ids.taskId = requestContext.taskId;
          ids.contextId = requestContext.contextId;
          bus.publish(
            AgentEvent.task(makeTask(ids.taskId, TaskState.TASK_STATE_SUBMITTED, ids.contextId))
          );
          bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
          return;
        }
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_COMPLETED));
      });

      const turn1 = handler.sendMessage(
        { message: userMessage('msg-turn1'), tenant: '', configuration: undefined, metadata: {} },
        serverContext
      );
      await inputRequiredStored.promise;

      const resubscribe = handler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      expect((snapshot.payload!.value as Task).status?.state).toBe(
        TaskState.TASK_STATE_INPUT_REQUIRED
      );

      const remaining = collect(resubscribe);
      releaseInputRequiredSave.resolve();
      await turn1;

      const turn2 = handler.sendMessage(
        {
          message: {
            ...userMessage('msg-turn2'),
            taskId: ids.taskId,
            contextId: ids.contextId,
          },
          tenant: '',
          configuration: undefined,
          metadata: {},
        },
        serverContext
      );

      const frames = await remaining;
      await turn2;

      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_COMPLETED]);
    });

    it('does not duplicate a pre-attach event when the store does not keep generation', async () => {
      const generationDroppingStore = new GenerationDroppingTaskStore();
      const localHandler = new DefaultRequestHandler(
        agentCard,
        generationDroppingStore,
        mockExecutor,
        new DefaultExecutionEventBusManager()
      );

      const workingStored = deferred();
      const releaseWorkingSave = deferred();
      const publishCompleted = deferred();
      const realSave = generationDroppingStore.save.bind(generationDroppingStore);
      let saveCount = 0;
      vi.spyOn(generationDroppingStore, 'save').mockImplementation(async (task, context) => {
        saveCount++;
        await realSave(task, context);
        if (saveCount === 2) {
          workingStored.resolve();
          await releaseWorkingSave.promise;
        }
      });

      const ids = { taskId: '', contextId: '' };
      mockExecutor.execute.mockImplementation(async (requestContext, bus) => {
        ids.taskId = requestContext.taskId;
        ids.contextId = requestContext.contextId;
        bus.publish(
          AgentEvent.task(makeTask(ids.taskId, TaskState.TASK_STATE_SUBMITTED, ids.contextId))
        );
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_WORKING));
        await publishCompleted.promise;
        bus.publish(statusEvent(ids.taskId, ids.contextId, TaskState.TASK_STATE_COMPLETED));
      });

      const sending = localHandler.sendMessage(
        {
          message: userMessage('msg-no-gen-preattach'),
          tenant: '',
          configuration: undefined,
          metadata: {},
        },
        serverContext
      );
      await workingStored.promise;

      const resubscribe = localHandler.resubscribe({ id: ids.taskId, tenant: '' }, serverContext);
      const snapshot = (await resubscribe.next()).value as StreamResponse;
      expect((snapshot.payload!.value as Task).status?.state).toBe(TaskState.TASK_STATE_WORKING);
      expect(frameGeneration(snapshot)).toBeUndefined();

      const remaining = collect(resubscribe);
      releaseWorkingSave.resolve();
      publishCompleted.resolve();

      const frames = await remaining;
      await sending;

      expect(
        frames.map((frame) => (frame.payload!.value as TaskStatusUpdateEvent).status?.state)
      ).toEqual([TaskState.TASK_STATE_COMPLETED]);
    });
  });
});

/** Store that hands out and keeps its own objects, as a store without copies would. */
class LiveObjectTaskStore implements TaskStore {
  private readonly tasks = new Map<string, Task>();
  async save(task: Task): Promise<void> {
    const existing = this.tasks.get(task.id);
    if (existing) {
      Object.assign(existing, task);
    } else {
      this.tasks.set(task.id, task);
    }
  }
  async load(taskId: string): Promise<Task | undefined> {
    return this.tasks.get(taskId);
  }
  async list(_params: ListTasksRequest): Promise<ListTasksResponse> {
    return { tasks: [...this.tasks.values()], nextPageToken: '', pageSize: 0, totalSize: 0 };
  }
}

/** Store from before v1.1 that does not round-trip `generation`. */
class GenerationDroppingTaskStore extends InMemoryTaskStore {
  async save(task: Task, context: ServerCallContext): Promise<void> {
    await super.save({ ...task, generation: undefined }, context);
  }
}
