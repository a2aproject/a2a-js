import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DefaultRequestHandler, TaskStore } from '../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../src/server/events/execution_event_bus.js';
import { DefaultExecutionEventBusManager } from '../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../src/server/context.js';
import { RequestContext } from '../../src/server/agent_execution/request_context.js';
import { AgentExecutor } from '../../src/server/agent_execution/agent_executor.js';
import type { A2APlugin } from '../../src/plugins/index.js';
import {
  Role,
  StreamResponse,
  Task,
  TaskState,
  TaskStatusUpdateEvent,
} from '../../src/types/pb/a2a.js';
import { DeferredSettleBusManager, DelayingTaskStore, waitFor } from './support/delaying.js';
import { agentCard, drain, lastState, makeParams } from './support/fixtures.js';

const STORE_DELAY_MS = 25;
const BUS_DELAY_MS = 60;

/** Publishes a Task, an agent Message into history, then completes. */
class ChattyExecutor implements AgentExecutor {
  public taskId = '';
  public contextId = '';

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    this.taskId = ctx.taskId;
    this.contextId = ctx.contextId;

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
          state: TaskState.TASK_STATE_WORKING,
          message: {
            messageId: `agent-${ctx.taskId}`,
            role: Role.ROLE_AGENT,
            parts: [
              {
                content: { $case: 'text', value: 'working on it' },
                mediaType: 'text/plain',
                filename: '',
                metadata: undefined,
              },
            ],
            taskId: ctx.taskId,
            contextId: ctx.contextId,
            extensions: [],
            metadata: {},
            referenceTaskIds: [],
          },
          timestamp: undefined,
        },
        metadata: {},
      })
    );

    bus.publish(
      AgentEvent.artifactUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        artifact: {
          artifactId: `artifact-${ctx.taskId}`,
          name: 'result',
          description: '',
          parts: [
            {
              content: { $case: 'text', value: 'the answer' },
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
  }

  async cancelTask(): Promise<void> {}
}

// A database-backed TaskStore has latency on every read and write. These cover
// the latency dimension only: the store still deep-copies on load and save, as
// the built-in one does.
describe('delayed task store', () => {
  let taskStore: DelayingTaskStore;
  let busManager: DefaultExecutionEventBusManager;
  const serverContext = new ServerCallContext();

  beforeEach(() => {
    taskStore = new DelayingTaskStore(STORE_DELAY_MS);
    busManager = new DefaultExecutionEventBusManager();
  });

  const makeHandler = (executor: AgentExecutor) =>
    new DefaultRequestHandler(agentCard, taskStore, executor, busManager);

  it('blocking sendMessage completes and persists the full task', async () => {
    const executor = new ChattyExecutor();
    const result = (await makeHandler(executor).sendMessage(
      makeParams('delayed-store-blocking'),
      serverContext
    )) as Task;

    expect(result.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    const stored = await taskStore.load(result.id, serverContext);
    expect(stored?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(stored?.artifacts).toHaveLength(1);
    // The user turn plus the agent's WORKING message.
    expect(stored?.history?.length).toBeGreaterThanOrEqual(2);
  });

  it('sendMessageStream completes against a slow store', async () => {
    const executor = new ChattyExecutor();
    const events = await drain(
      makeHandler(executor).sendMessageStream(makeParams('delayed-store-stream'), serverContext)
    );

    expect(lastState(events)).toBe(TaskState.TASK_STATE_COMPLETED);
    const stored = await taskStore.load(executor.taskId, serverContext);
    expect(stored?.artifacts).toHaveLength(1);
  });

  it('getTask returns the persisted history after completion', async () => {
    const executor = new ChattyExecutor();
    const handler = makeHandler(executor);
    const result = (await handler.sendMessage(
      makeParams('delayed-store-gettask'),
      serverContext
    )) as Task;

    const fetched = await handler.getTask({ id: result.id, tenant: '' }, serverContext);
    expect(fetched.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(fetched.history?.length).toBeGreaterThanOrEqual(2);
  });

  it('two sequential turns on the same task accumulate history', async () => {
    // Second turn re-reads through the slow store before merging, so a
    // read-modify-write that lost the race would drop the first turn.
    class PausingExecutor implements AgentExecutor {
      public taskId = '';
      public turn = 0;

      async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
        this.taskId = ctx.taskId;
        this.turn += 1;
        const terminal =
          this.turn === 1 ? TaskState.TASK_STATE_INPUT_REQUIRED : TaskState.TASK_STATE_COMPLETED;
        bus.publish(
          AgentEvent.task({
            id: ctx.taskId,
            contextId: ctx.contextId,
            status: {
              state: TaskState.TASK_STATE_WORKING,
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
            status: { state: terminal, message: undefined, timestamp: undefined },
            metadata: {},
          })
        );
      }

      async cancelTask(): Promise<void> {}
    }

    const executor = new PausingExecutor();
    const handler = makeHandler(executor);

    const first = (await handler.sendMessage(
      makeParams('delayed-store-turn-1', 'first'),
      serverContext
    )) as Task;
    expect(first.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);

    const followUp = makeParams('delayed-store-turn-2', 'second');
    followUp.message!.taskId = first.id;
    followUp.message!.contextId = first.contextId;
    const second = (await handler.sendMessage(followUp, serverContext)) as Task;

    expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    const texts = (second.history ?? []).flatMap((message) =>
      message.parts.map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
    );
    expect(texts).toContain('first');
    expect(texts).toContain('second');
  });

  const makeTaskEvent = (taskId: string, contextId: string) =>
    AgentEvent.task({
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: undefined },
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

  const makeDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
      resolve = resolvePromise;
    });
    return { promise, resolve };
  };

  it('resubscribe during an in-flight slow-store save does not re-emit events already reflected in the opening snapshot', async () => {
    const workingWritten = makeDeferred();
    const saveGate = makeDeferred();
    const executorGate = makeDeferred();

    const gatedStore: TaskStore = {
      load: (taskId, context) => taskStore.load(taskId, context),
      list: (params, context) => taskStore.list(params, context),
      async save(task, context) {
        await taskStore.save(task, context);
        if (task.status?.state === TaskState.TASK_STATE_WORKING) {
          workingWritten.resolve();
          await saveGate.promise;
        }
      },
    };

    let observedTaskId = '';
    const executor: AgentExecutor = {
      async execute(requestContext, bus) {
        observedTaskId = requestContext.taskId;
        bus.publish(makeTaskEvent(requestContext.taskId, requestContext.contextId));
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_WORKING
          )
        );
        await executorGate.promise;
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_COMPLETED
          )
        );
      },
      async cancelTask() {},
    };

    const handler = new DefaultRequestHandler(agentCard, gatedStore, executor, busManager);
    const sending = handler.sendMessage(makeParams('delayed-resub-handoff'), serverContext);

    await workingWritten.promise;

    // Subscribe while WORKING (gen=2) is written to the store but before fan-out runs.
    const iterator = handler
      .resubscribe({ id: observedTaskId, tenant: '' }, serverContext)
      [Symbol.asyncIterator]();
    const openingFrame = await iterator.next();
    expect(openingFrame.done).toBe(false);
    const openingTask = (openingFrame.value as StreamResponse).payload as {
      $case: 'task';
      value: Task;
    };
    expect(openingTask.value.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(openingTask.value.generation).toBe(2);

    saveGate.resolve();
    executorGate.resolve();

    const liveFrames: StreamResponse[] = [];
    for await (const streamEvent of { [Symbol.asyncIterator]: () => iterator }) {
      liveFrames.push(streamEvent);
    }
    await sending;

    // Buffered WORKING (gen=2) must be skipped; only COMPLETED (gen=3) is emitted.
    expect(liveFrames).toHaveLength(1);
    const completedUpdate = (
      liveFrames[0].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }
    ).value;
    expect(completedUpdate.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(completedUpdate.generation).toBe(3);
  });

  it('retiring INPUT_REQUIRED save coordinates cleanly with concurrent cancelTask', async () => {
    const inputRequiredSaving = makeDeferred();
    const saveGate = makeDeferred();

    const gatedStore: TaskStore = {
      load: (taskId, context) => taskStore.load(taskId, context),
      list: (params, context) => taskStore.list(params, context),
      async save(task, context) {
        if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
          inputRequiredSaving.resolve();
          await saveGate.promise;
        }
        await taskStore.save(task, context);
      },
    };

    let cancelTaskId = '';
    const executor: AgentExecutor = {
      async execute(requestContext, bus) {
        cancelTaskId = requestContext.taskId;
        bus.publish(makeTaskEvent(requestContext.taskId, requestContext.contextId));
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_INPUT_REQUIRED
          )
        );
      },
      async cancelTask(taskId, bus) {
        bus.publish(makeStatusEvent(taskId, `ctx-${taskId}`, TaskState.TASK_STATE_CANCELED));
      },
    };

    const handler = new DefaultRequestHandler(agentCard, gatedStore, executor, busManager);
    const turnOnePromise = handler.sendMessage(makeParams('retiring-cancel-1'), serverContext);

    await inputRequiredSaving.promise;
    const cancelPromise = handler.cancelTask(
      { id: cancelTaskId, tenant: '', metadata: {} },
      serverContext
    );
    saveGate.resolve();

    const [turnOneResult, canceledResult] = await Promise.all([turnOnePromise, cancelPromise]);
    expect((turnOneResult as Task).status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(canceledResult.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(canceledResult.generation).toBe(3);
  });

  it('follow-up sendMessage arriving while an earlier WORKING hook pauses after INPUT_REQUIRED is published does not lose Turn 2 events', async () => {
    const workingHookEntered = makeDeferred();
    const hookGate = makeDeferred();

    const slowHookPlugin: A2APlugin = {
      name: 'working-hook-pause',
      async onTaskEvent(info) {
        if (
          info.fromState === TaskState.TASK_STATE_SUBMITTED &&
          info.toState === TaskState.TASK_STATE_WORKING
        ) {
          workingHookEntered.resolve();
          await hookGate.promise;
        }
      },
    };

    let followUpTurn = 0;
    let followUpTaskId = '';
    let followUpContextId = '';
    const executor: AgentExecutor = {
      async execute(requestContext, bus) {
        followUpTurn += 1;
        if (followUpTurn === 1) {
          followUpTaskId = requestContext.taskId;
          followUpContextId = requestContext.contextId;
          bus.publish(makeTaskEvent(followUpTaskId, followUpContextId));
          bus.publish(
            makeStatusEvent(followUpTaskId, followUpContextId, TaskState.TASK_STATE_WORKING)
          );
          // Published before the drain dequeues it; drain must retire on publish so Turn 2 gets a fresh drain.
          bus.publish(
            makeStatusEvent(followUpTaskId, followUpContextId, TaskState.TASK_STATE_INPUT_REQUIRED)
          );
          return;
        }
        bus.publish(
          makeStatusEvent(
            requestContext.taskId,
            requestContext.contextId,
            TaskState.TASK_STATE_COMPLETED
          )
        );
      },
      async cancelTask() {},
    };

    const handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      executor,
      new DefaultExecutionEventBusManager(),
      undefined,
      undefined,
      undefined,
      undefined,
      { plugins: [slowHookPlugin] }
    );

    const firstTurnPromise = handler.sendMessage(makeParams('retiring-followup-1'), serverContext);
    await workingHookEntered.promise;

    const followUpParams = makeParams('retiring-followup-2', 'follow up');
    followUpParams.message!.taskId = followUpTaskId;
    followUpParams.message!.contextId = followUpContextId;
    const secondTurnPromise = handler.sendMessage(followUpParams, serverContext);

    // Events are saved in publish order, so Turn 2 waits behind Turn 1's hook.
    hookGate.resolve();
    const [firstTurnResult, secondTurnResult] = (await Promise.all([
      firstTurnPromise,
      secondTurnPromise,
    ])) as Task[];

    expect(firstTurnResult.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(secondTurnResult.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    const stored = await taskStore.load(followUpTaskId, serverContext);
    expect(stored?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  describe('combined with a delayed event bus', () => {
    let deferredManager: DeferredSettleBusManager;

    beforeEach(() => {
      deferredManager = new DeferredSettleBusManager(BUS_DELAY_MS);
    });

    afterEach(() => {
      deferredManager.disposeAll();
    });

    it('completes when both the store and the bus are slow', async () => {
      const executor = new ChattyExecutor();
      const handler = new DefaultRequestHandler(agentCard, taskStore, executor, deferredManager);

      const result = (await handler.sendMessage(
        makeParams('delayed-store-and-bus'),
        serverContext
      )) as Task;

      expect(result.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      await waitFor(
        () => deferredManager.getByTaskId(executor.taskId) === undefined,
        'the manager to release the bus'
      );
    });
  });

  // The cases below need a store that hands back live references rather than
  // deep copies. They fail today: the SDK mutates store-returned objects in
  // place, which is only safe because InMemoryTaskStore clones. Tracked as
  // Tier 1 of the custom-integration audit, out of scope for the settle seam.
  describe('non-cloning task store (Tier 1 — not yet supported)', () => {
    it.todo(
      'getTask with historyLength 0 must not truncate the stored history (default_request_handler.ts _applyHistoryLengthSemantics on the loaded task)'
    );
    it.todo('listTasks with historyLength must not truncate stored histories for the same reason');
    it.todo(
      'a streaming push-notification payload must not be retro-mutated by later history trimming (clone asymmetry between _processEvents and sendMessageStream)'
    );
    it.todo(
      'a custom OwnerResolver must still serialize concurrent writes (result_manager.ts lockKey hardcodes context.user?.userName)'
    );
  });
});
