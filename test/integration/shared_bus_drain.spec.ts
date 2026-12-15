import { describe, expect, it, vi } from 'vitest';

import { DefaultRequestHandler, InMemoryTaskStore, TaskStore } from '../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../src/server/events/execution_event_bus.js';
import { DefaultExecutionEventBusManager } from '../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../src/server/context.js';
import { RequestContext } from '../../src/server/agent_execution/request_context.js';
import { AgentExecutor } from '../../src/server/agent_execution/agent_executor.js';
import type { A2APlugin, TaskEventInfo } from '../../src/plugins/index.js';
import { StreamResponse, Task, TaskState } from '../../src/types/pb/a2a.js';
import { settlesWithin, sleep } from './support/delaying.js';
import { agentCard, makeParams } from './support/fixtures.js';

// Follow-ups, cancels and resubscribers that join a bus while earlier events
// are still being saved. Follow-ups to a running task are allowed by the spec
// (§3.3, §4.1.3, §7.6.1).

const taskEvent = (taskId: string, contextId: string, state: TaskState) =>
  AgentEvent.task({
    id: taskId,
    contextId,
    status: { state, message: undefined, timestamp: undefined },
    artifacts: [],
    history: [],
    metadata: {},
  });

const statusEvent = (taskId: string, contextId: string, state: TaskState) =>
  AgentEvent.statusUpdate({
    taskId,
    contextId,
    status: { state, message: undefined, timestamp: undefined },
    metadata: {},
  });

const appendChunk = (taskId: string, contextId: string, text: string) =>
  AgentEvent.artifactUpdate({
    taskId,
    contextId,
    artifact: {
      artifactId: 'chunked',
      name: 'chunked',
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
    append: true,
    lastChunk: false,
    metadata: {},
  });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

const followUp = (messageId: string, taskId: string, contextId: string) => {
  const params = makeParams(messageId, 'follow up');
  params.message!.taskId = taskId;
  params.message!.contextId = contextId;
  return params;
};

/** Resolves once `store` saves a task with at least `messages` history entries. */
const savedHistory = (store: TaskStore, messages: number): Promise<void> =>
  new Promise((resolve) => {
    const realSave = store.save.bind(store);
    vi.spyOn(store, 'save').mockImplementation(async (task, context) => {
      await realSave(task, context);
      if ((task.history?.length ?? 0) >= messages) {
        resolve();
      }
    });
  });

const frameState = (frame: StreamResponse): TaskState | undefined =>
  frame.payload?.$case === 'task' || frame.payload?.$case === 'statusUpdate'
    ? frame.payload.value.status?.state
    : undefined;

/** Executor whose turns are scripted per call, in order. */
class ScriptedExecutor implements AgentExecutor {
  public taskId = '';
  public contextId = '';
  private readonly turns: ((bus: ExecutionEventBus, ctx: RequestContext) => Promise<void> | void)[];

  constructor(...turns: ((bus: ExecutionEventBus, ctx: RequestContext) => Promise<void> | void)[]) {
    this.turns = turns;
  }

  public turnsStarted = 0;
  public turnsFinished = 0;
  public cancelCalls = 0;

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    this.taskId = ctx.taskId;
    this.contextId = ctx.contextId;
    this.turnsStarted += 1;
    try {
      await this.turns[this.turnsStarted - 1]?.(bus, ctx);
    } finally {
      this.turnsFinished += 1;
    }
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    this.cancelCalls += 1;
    bus.publish(statusEvent(taskId, this.contextId, TaskState.TASK_STATE_CANCELED));
  }
}

describe('shared persistence drain', () => {
  const serverContext = new ServerCallContext();

  it('a blocking follow-up returns its own result, not the AUTH_REQUIRED still being saved', async () => {
    const { taskStore, workingSaving, releaseWorking } = backloggedStore();
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const firstTurn = handler.sendMessage(makeParams('blocking-followup-1'), serverContext);
    await workingSaving.promise;
    // The follow-up's message lands before AUTH_REQUIRED is saved, so it joins with that event pending.
    const secondTurn = handler.sendMessage(
      followUp('blocking-followup-2', executor.taskId, executor.contextId),
      serverContext
    );
    releaseWorking();

    expect(((await secondTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(((await firstTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
  });

  it('a streaming follow-up starts with its own Task while earlier events are still being saved', async () => {
    const { taskStore, workingSaving, releaseWorking } = backloggedStore();
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const firstTurn = handler.sendMessage(makeParams('stream-followup-1'), serverContext);
    await workingSaving.promise;
    const stream = handler.sendMessageStream(
      followUp('stream-followup-2', executor.taskId, executor.contextId),
      serverContext
    );
    const firstFrame = stream.next();
    releaseWorking();
    const frames: StreamResponse[] = [(await firstFrame).value as StreamResponse];
    for await (const frame of stream) {
      frames.push(frame);
    }

    expect(frames.map((frame) => frame.payload?.$case)).toEqual(['task', 'statusUpdate']);
    expect(frameState(frames[1])).toBe(TaskState.TASK_STATE_COMPLETED);
    await firstTurn;
  });

  it.each([
    { name: 'WORKING', pending: TaskState.TASK_STATE_WORKING },
    { name: 'COMPLETED', pending: TaskState.TASK_STATE_COMPLETED },
  ])(
    'delivers $name once when a resubscriber takes its snapshot before the pending write commits',
    async ({ pending }) => {
      const saving = deferred();
      const release = deferred();
      const taskStore = new HookedTaskStore(async (task) => {
        if (task.status?.state === pending) {
          saving.resolve();
          await release.promise;
        }
      });
      const executor = new ScriptedExecutor(async (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, pending));
        await release.promise;
        if (pending === TaskState.TASK_STATE_WORKING) {
          bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
        }
      });
      const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

      const send = handler.sendMessage(makeParams('pending-save'), serverContext);
      await saving.promise;
      // The event has left the bus but is still absent from the stored snapshot.
      const stream = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
      const snapshot = await stream.next();
      release.resolve();
      const frames: StreamResponse[] = [snapshot.value as StreamResponse];
      for await (const frame of stream) {
        frames.push(frame);
      }
      await send;

      const expected = [TaskState.TASK_STATE_SUBMITTED, pending];
      if (pending === TaskState.TASK_STATE_WORKING) {
        expected.push(TaskState.TASK_STATE_COMPLETED);
      }
      expect(frames.map(frameState)).toEqual(expected);
    }
  );

  it('a resubscriber attached while a turn retires follows the follow-up turn to COMPLETED', async () => {
    const taskStore = new InMemoryTaskStore();
    const workingHook = deferred();
    const hookGate = deferred();
    let pauseHook = true;
    const plugin: A2APlugin = {
      name: 'pause-after-working',
      async onTaskEvent(info: TaskEventInfo) {
        if (pauseHook && info.toState === TaskState.TASK_STATE_WORKING) {
          pauseHook = false;
          workingHook.resolve();
          await hookGate.promise;
        }
      },
    };
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      executor,
      new DefaultExecutionEventBusManager(),
      undefined,
      undefined,
      undefined,
      undefined,
      { plugins: [plugin] }
    );

    const firstTurn = handler.sendMessage(makeParams('retiring-1'), serverContext);
    await workingHook.promise;
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    const frames: StreamResponse[] = [(await resubscribe.next()).value as StreamResponse];
    const secondTurn = handler.sendMessage(
      followUp('retiring-2', executor.taskId, executor.contextId),
      serverContext
    );
    hookGate.resolve();
    for await (const frame of resubscribe) {
      frames.push(frame);
    }

    expect(frames.map(frameState).at(-1)).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(((await firstTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(((await secondTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it('a follow-up that joins while INPUT_REQUIRED is saving is delivered after it, in order', async () => {
    const taskStore = new InMemoryTaskStore();
    const inputHook = deferred();
    const hookGate = deferred();
    const pushed: (TaskState | undefined)[] = [];
    let pauseHook = true;
    const plugin: A2APlugin = {
      name: 'pause-at-input-required',
      async onTaskEvent(info: TaskEventInfo) {
        if (pauseHook && info.toState === TaskState.TASK_STATE_INPUT_REQUIRED) {
          pauseHook = false;
          inputHook.resolve();
          await hookGate.promise;
        }
      },
    };
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = new DefaultRequestHandler(
      { ...agentCard, capabilities: { ...agentCard.capabilities!, pushNotifications: true } },
      taskStore,
      executor,
      new DefaultExecutionEventBusManager(),
      undefined,
      {
        send: async (response: StreamResponse) => {
          pushed.push(frameState(response));
        },
      },
      undefined,
      undefined,
      { plugins: [plugin] }
    );

    const firstTurn = handler.sendMessage(makeParams('order-1'), serverContext);
    await inputHook.promise;
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    const snapshot = (await resubscribe.next()).value as StreamResponse;
    const secondTurn = handler.sendMessage(
      followUp('order-2', executor.taskId, executor.contextId),
      serverContext
    );
    // The follow-up's turn starts only after it has joined the drain.
    await vi.waitFor(() => expect(executor.turnsStarted).toBe(2));
    hookGate.resolve();
    const frames: StreamResponse[] = [];
    for await (const frame of resubscribe) {
      frames.push(frame);
    }
    await Promise.all([firstTurn, secondTurn]);

    // INPUT_REQUIRED was saved before the resubscriber attached, so the snapshot carries it.
    expect(frameState(snapshot)).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(frames.map(frameState)).toEqual([TaskState.TASK_STATE_COMPLETED]);
    expect(pushed.slice(-2)).toEqual([
      TaskState.TASK_STATE_INPUT_REQUIRED,
      TaskState.TASK_STATE_COMPLETED,
    ]);
  });

  it('a resubscriber watching an idle bus moves onto the follow-up drain without duplicates', async () => {
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const busManager = new DefaultExecutionEventBusManager();
    const handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      executor,
      busManager
    );
    await handler.sendMessage(makeParams('handover-1'), serverContext);
    // The executor has returned and the bus stays alive at INPUT_REQUIRED.
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));
    expect(busManager.getByTaskId(executor.taskId, serverContext)).toBeDefined();

    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    await resubscribe.next();
    await handler.sendMessage(
      followUp('handover-2', executor.taskId, executor.contextId),
      serverContext
    );
    const frames: StreamResponse[] = [];
    for await (const frame of resubscribe) {
      frames.push(frame);
    }

    expect(frames.map((frame) => [frame.payload?.$case, frameState(frame)])).toEqual([
      ['task', TaskState.TASK_STATE_WORKING],
      ['statusUpdate', TaskState.TASK_STATE_COMPLETED],
    ]);
    const generations = frames.map((frame) =>
      frame.payload?.$case === 'task' || frame.payload?.$case === 'statusUpdate'
        ? frame.payload.value.generation
        : undefined
    );
    expect(generations.every((generation) => generation !== undefined)).toBe(true);
  });

  it('cancelTask succeeds when an earlier event on the same drain failed to save', async () => {
    const workingSaving = deferred();
    const workingGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED) {
        workingSaving.resolve();
        await workingGate.promise;
        throw new Error('transient store error');
      }
    });
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
    });
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const stream = handler.sendMessageStream(makeParams('cancel-error-1'), serverContext);
    await stream.next();
    await workingSaving.promise;
    const canceling = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    workingGate.resolve();

    await expect(canceling).resolves.toMatchObject({
      status: { state: TaskState.TASK_STATE_CANCELED },
    });
    await expect(stream.next()).rejects.toThrow('transient store error');
  });

  it('resubscribe never saves, so two handlers sharing a bus store each chunk once', async () => {
    const taskStore = new InMemoryTaskStore();
    const sharedBuses = new DefaultExecutionEventBusManager();
    const chunkGate = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      await chunkGate.promise;
      bus.publish(appendChunk(ctx.taskId, ctx.contextId, 'CHUNK'));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
    });
    const sendingHandler = new DefaultRequestHandler(agentCard, taskStore, executor, sharedBuses);
    const watchingHandler = new DefaultRequestHandler(agentCard, taskStore, executor, sharedBuses);

    const firstSave = savedHistory(taskStore, 1);
    const sending = sendingHandler.sendMessage(makeParams('shared-bus-1'), serverContext);
    await firstSave;
    const resubscribe = watchingHandler.resubscribe(
      { id: executor.taskId, tenant: '' },
      serverContext
    );
    await resubscribe.next();
    chunkGate.resolve();
    for await (const frame of resubscribe) {
      void frame;
    }
    await sending;

    const stored = await taskStore.load(executor.taskId, serverContext);
    const text = stored?.artifacts?.[0]?.parts
      .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
      .join('');
    expect(text).toBe('CHUNK');
  });

  it('each event is saved with the context of the request it belongs to', async () => {
    const savedBy: string[] = [];
    const taskStore = new ContextRecordingTaskStore(savedBy);
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);
    const firstContext = new ServerCallContext({ state: new Map([['request', 'first']]) });
    const secondContext = new ServerCallContext({ state: new Map([['request', 'second']]) });

    await handler.sendMessage(makeParams('context-1'), firstContext);
    savedBy.length = 0;
    await handler.sendMessage(
      followUp('context-2', executor.taskId, executor.contextId),
      secondContext
    );

    // The follow-up message append, then COMPLETED: both in the follow-up's context.
    expect(savedBy).toEqual(['second', 'second']);
  });

  it('a follow-up that joins while a failed drain saves FAILED still resolves', async () => {
    const authSaving = deferred();
    const authGate = deferred();
    const failedSaving = deferred();
    const failedGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED) {
        authSaving.resolve();
        await authGate.promise;
        throw new Error('AUTH_REQUIRED save failed');
      }
      if (task.status?.state === TaskState.TASK_STATE_FAILED) {
        failedSaving.resolve();
        await failedGate.promise;
      }
    });
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      }
    );
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    // Non-blocking: the caller leaves with the WORKING task, so the failure is unattended.
    const params = makeParams('failed-drain-1');
    params.configuration = {
      acceptedOutputModes: [],
      returnImmediately: true,
      taskPushNotificationConfig: undefined,
    };
    await handler.sendMessage(params, serverContext);
    await authSaving.promise;

    // The follow-up's message lands right after the failed save, then it joins.
    const followUpResult = handler.sendMessage(
      followUp('failed-drain-2', executor.taskId, executor.contextId),
      serverContext
    );
    authGate.resolve();
    await failedSaving.promise;
    await vi.waitFor(() => expect(executor.turnsStarted).toBe(2));
    failedGate.resolve();

    const outcome = await settlesWithin(followUpResult, 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Task).status?.state).toBe(TaskState.TASK_STATE_FAILED);
  });

  it('a cancel the executor rejects does not stop a follow-up that joined after it', async () => {
    const cancelEntered = deferred();
    const cancelGate = deferred();
    const finishFollowUp = deferred();
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      },
      async (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        await finishFollowUp.promise;
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    executor.cancelTask = async () => {
      cancelEntered.resolve();
      await cancelGate.promise;
      throw new Error('cancel refused');
    };
    const busManager = new DefaultExecutionEventBusManager();
    const taskStore = new InMemoryTaskStore();
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor, busManager);
    await handler.sendMessage(makeParams('cancel-refused-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    // The cancel joins the idle bus, then a non-blocking follow-up joins and returns.
    const canceling = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await cancelEntered.promise;
    const nonBlocking = followUp('cancel-refused-2', executor.taskId, executor.contextId);
    nonBlocking.configuration = {
      acceptedOutputModes: [],
      returnImmediately: true,
      taskPushNotificationConfig: undefined,
    };
    await handler.sendMessage(nonBlocking, serverContext);
    cancelGate.resolve();
    await expect(canceling).rejects.toThrow('cancel refused');

    finishFollowUp.resolve();
    await vi.waitFor(async () =>
      expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
        TaskState.TASK_STATE_COMPLETED
      )
    );
  });

  it('a second cancel that joins while CANCELED is saving resolves with the first', async () => {
    const canceledSaving = deferred();
    const saveGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) {
        canceledSaving.resolve();
        await saveGate.promise;
      }
    });
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    // An idempotent executor publishes CANCELED only once.
    executor.cancelTask = async (taskId, bus) => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 1) {
        bus.publish(statusEvent(taskId, executor.contextId, TaskState.TASK_STATE_CANCELED));
      }
    };
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);
    await handler.sendMessage(makeParams('double-cancel-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    const firstCancel = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await canceledSaving.promise;
    const secondCancel = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(2));
    saveGate.resolve();

    const results = await settlesWithin(Promise.all([firstCancel, secondCancel]), 2_000);
    expect(results).not.toBe('pending');
    expect((results as Task[]).map((task) => task.status?.state)).toEqual([
      TaskState.TASK_STATE_CANCELED,
      TaskState.TASK_STATE_CANCELED,
    ]);
  });

  it('releases the bus when one execution ends the task while another is still running', async () => {
    const firstTurnDone = deferred();
    const secondTurnStarted = deferred();
    const holdSecondTurn = deferred();
    const executor = new ScriptedExecutor(
      async (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
        await firstTurnDone.promise;
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      },
      async () => {
        secondTurnStarted.resolve();
        await holdSecondTurn.promise;
      }
    );
    const busManager = new DefaultExecutionEventBusManager();
    const handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      executor,
      busManager
    );
    await handler.sendMessage(makeParams('terminal-sibling-1'), serverContext);
    const followUpResult = handler.sendMessage(
      followUp('terminal-sibling-2', executor.taskId, executor.contextId),
      serverContext
    );
    await secondTurnStarted.promise;

    firstTurnDone.resolve();
    expect(((await followUpResult) as Task).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));
    expect(busManager.getByTaskId(executor.taskId, serverContext)).toBeUndefined();
    holdSecondTurn.resolve();
  });

  it('closes a stream on a terminal update the store ignored, so the client sees the end', async () => {
    const taskStore = new InMemoryTaskStore();
    const holdTurn = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      await holdTurn.promise;
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
    });
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const stream = handler.sendMessageStream(makeParams('ignored-end-1'), serverContext);
    const frames: StreamResponse[] = [(await stream.next()).value as StreamResponse];
    // Another replica cancels the task directly in the store, so COMPLETED is ignored.
    const stored = (await taskStore.load(executor.taskId, serverContext))!;
    await taskStore.save(
      {
        ...stored,
        status: { state: TaskState.TASK_STATE_CANCELED, message: undefined, timestamp: undefined },
      },
      serverContext
    );
    holdTurn.resolve();
    for await (const frame of stream) {
      frames.push(frame);
    }

    expect(frames.map(frameState)).toEqual([
      TaskState.TASK_STATE_WORKING,
      TaskState.TASK_STATE_COMPLETED,
    ]);
  });

  it('ends a resubscriber at INPUT_REQUIRED when the cancel that kept the drain going is refused', async () => {
    const inputSaving = deferred();
    const saveGate = deferred();
    const cancelEntered = deferred();
    const cancelGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        inputSaving.resolve();
        await saveGate.promise;
      }
    });
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    executor.cancelTask = async () => {
      cancelEntered.resolve();
      await cancelGate.promise;
      throw new Error('cancel refused');
    };
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const sending = handler.sendMessage(makeParams('refused-cancel-1'), serverContext);
    await inputSaving.promise;
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    await resubscribe.next();
    // The cancel joins while INPUT_REQUIRED is saving, so the drain doesn't stop there.
    const canceling = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await cancelEntered.promise;
    saveGate.resolve();
    await sending;
    cancelGate.resolve();
    await expect(canceling).rejects.toThrow('cancel refused');

    const ended = await settlesWithin(
      (async () => {
        for await (const frame of resubscribe) {
          void frame;
        }
      })(),
      2_000
    );
    expect(ended).not.toBe('pending');
  });

  it('a cancel that read the task before another cancel finished returns CANCELED', async () => {
    const loadGate = deferred();
    let gateNextLoad = false;
    class SlowLoadStore extends InMemoryTaskStore {
      async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
        const task = await super.load(taskId, context);
        if (gateNextLoad) {
          gateNextLoad = false;
          await loadGate.promise;
        }
        return task;
      }
    }
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    // An idempotent executor publishes CANCELED only once.
    executor.cancelTask = async (taskId, bus) => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 1) {
        bus.publish(statusEvent(taskId, executor.contextId, TaskState.TASK_STATE_CANCELED));
      }
    };
    const handler = new DefaultRequestHandler(agentCard, new SlowLoadStore(), executor);
    await handler.sendMessage(makeParams('stale-cancel-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    // The late cancel reads INPUT_REQUIRED, then waits while the other cancel completes.
    gateNextLoad = true;
    const lateCancel = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await vi.waitFor(() => expect(gateNextLoad).toBe(false));
    await handler.cancelTask({ id: executor.taskId, tenant: '', metadata: {} }, serverContext);
    loadGate.resolve();

    const outcome = await settlesWithin(lateCancel, 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Task).status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(executor.cancelCalls).toBe(1);
  });

  it('a resubscriber on an idle bus keeps receiving events right after a refused cancel', async () => {
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    executor.cancelTask = async () => {
      throw new Error('cancel refused');
    };
    const busManager = new DefaultExecutionEventBusManager();
    const handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      executor,
      busManager
    );
    await handler.sendMessage(makeParams('refused-idle-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));
    const bus = busManager.getByTaskId(executor.taskId, serverContext)!;
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    await resubscribe.next();

    try {
      await handler.cancelTask({ id: executor.taskId, tenant: '', metadata: {} }, serverContext);
    } catch {
      // Published as soon as the caller resumes: the resubscriber must not miss it.
      bus.publish(statusEvent(executor.taskId, executor.contextId, TaskState.TASK_STATE_COMPLETED));
    }

    const frames = await settlesWithin(
      (async () => {
        const received: StreamResponse[] = [];
        for await (const frame of resubscribe) {
          received.push(frame);
        }
        return received;
      })(),
      2_000
    );
    expect(frames).not.toBe('pending');
    expect((frames as StreamResponse[]).map(frameState)).toEqual([TaskState.TASK_STATE_COMPLETED]);
  });

  it('a refused cancel that joined during a failed save does not keep the drain going', async () => {
    const authSaving = deferred();
    const authGate = deferred();
    const cancelEntered = deferred();
    const cancelGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED) {
        authSaving.resolve();
        await authGate.promise;
        throw new Error('AUTH_REQUIRED save failed');
      }
    });
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
    });
    executor.cancelTask = async () => {
      cancelEntered.resolve();
      await cancelGate.promise;
      throw new Error('cancel refused');
    };
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const stream = handler.sendMessageStream(makeParams('failed-then-refused-1'), serverContext);
    await stream.next();
    const streamFails = expect(stream.next()).rejects.toThrow('AUTH_REQUIRED save failed');
    await authSaving.promise;
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    await resubscribe.next();
    // The cancel joins while the AUTH_REQUIRED save is failing, so the drain carries on for it.
    const canceling = handler.cancelTask(
      { id: executor.taskId, tenant: '', metadata: {} },
      serverContext
    );
    await cancelEntered.promise;
    authGate.resolve();
    await streamFails;
    cancelGate.resolve();
    await expect(canceling).rejects.toThrow('cancel refused');

    const ended = await settlesWithin(
      (async () => {
        try {
          for await (const frame of resubscribe) {
            void frame;
          }
        } catch {
          // The resubscriber may end with the store error; it must not stay open.
        }
      })(),
      2_000
    );
    expect(ended).not.toBe('pending');
  });
});

/** Store that records which request context each save came from. */
class ContextRecordingTaskStore extends InMemoryTaskStore {
  constructor(private readonly savedBy: string[]) {
    super();
  }
  async save(task: Task, context: ServerCallContext): Promise<void> {
    this.savedBy.push(String(context.state.get('request')));
    await super.save(task, context);
  }
}

/** Store that runs `beforeSave` before each save, letting it throw or pause. */
class HookedTaskStore extends InMemoryTaskStore {
  constructor(
    private readonly beforeSave: (task: Task) => Promise<void>,
    private readonly delayMs = 0
  ) {
    super();
  }
  async save(task: Task, context: ServerCallContext): Promise<void> {
    await this.beforeSave(task);
    await sleep(this.delayMs);
    await super.save(task, context);
  }
}

/** A 5 ms store that holds the WORKING save until released, so later events back up behind it. */
function backloggedStore() {
  const workingSaving = deferred();
  const workingGate = deferred();
  const taskStore = new HookedTaskStore(async (task) => {
    if (task.status?.state === TaskState.TASK_STATE_WORKING && !task.history?.[1]) {
      workingSaving.resolve();
      await workingGate.promise;
    }
  }, 5);
  return { taskStore, workingSaving, releaseWorking: workingGate.resolve };
}
