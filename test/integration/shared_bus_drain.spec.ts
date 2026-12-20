import { describe, expect, it, vi } from 'vitest';

import { DefaultRequestHandler, InMemoryTaskStore, TaskStore } from '../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../src/server/events/execution_event_bus.js';
import { DefaultExecutionEventBusManager } from '../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../src/server/context.js';
import { RequestContext } from '../../src/server/agent_execution/request_context.js';
import { AgentExecutor } from '../../src/server/agent_execution/agent_executor.js';
import type { A2APlugin, TaskEventInfo } from '../../src/plugins/index.js';
import {
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskState,
  TaskStatusUpdateEvent,
} from '../../src/types/pb/a2a.js';
import { UnsupportedOperationError } from '../../src/errors/index.js';
import { settlesWithin, sleep } from './support/delaying.js';
import { agentCard, drain, makeParams } from './support/fixtures.js';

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

const artifactChunk = (taskId: string, contextId: string, text: string, append: boolean) =>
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
    append,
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

const frameState = (frame: StreamResponse): TaskState | undefined =>
  frame.payload?.$case === 'task' || frame.payload?.$case === 'statusUpdate'
    ? frame.payload.value.status?.state
    : undefined;

const frameGeneration = (frame: StreamResponse): number | undefined =>
  frame.payload?.$case === 'task' || frame.payload?.$case === 'statusUpdate'
    ? frame.payload.value.generation
    : undefined;

const pushAgentCard = {
  ...agentCard,
  capabilities: { ...agentCard.capabilities!, pushNotifications: true },
};

/** Push sender that records what it is asked to send. */
const recordingPushSender = (pushed: StreamResponse[]) => ({
  send: async (response: StreamResponse) => {
    pushed.push(response);
  },
});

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

const serverContext = new ServerCallContext();

const cancel = (handler: DefaultRequestHandler, executor: ScriptedExecutor) =>
  handler.cancelTask({ id: executor.taskId, tenant: '', metadata: {} }, serverContext);

const subscribeTo = (handler: DefaultRequestHandler, executor: ScriptedExecutor) =>
  handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);

/** `params` with `returnImmediately`, so `sendMessage` returns at the first event. */
const nonBlocking = (params: SendMessageRequest): SendMessageRequest => ({
  ...params,
  configuration: {
    acceptedOutputModes: [],
    returnImmediately: true,
    taskPushNotificationConfig: undefined,
  },
});

/** A handler for `executor`, with what the tests vary. Recording pushes turns push notifications on. */
const makeHandler = (
  executor: ScriptedExecutor,
  options: {
    taskStore?: TaskStore;
    busManager?: DefaultExecutionEventBusManager;
    pushed?: StreamResponse[];
    plugins?: A2APlugin[];
  } = {}
) =>
  new DefaultRequestHandler(
    options.pushed ? pushAgentCard : agentCard,
    options.taskStore ?? new InMemoryTaskStore(),
    executor,
    options.busManager ?? new DefaultExecutionEventBusManager(),
    undefined,
    options.pushed ? recordingPushSender(options.pushed) : undefined,
    undefined,
    undefined,
    { plugins: options.plugins ?? [] }
  );

describe('shared persistence drain', () => {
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
    const handler = makeHandler(executor, { taskStore });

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
    const handler = makeHandler(executor, { taskStore });

    const firstTurn = handler.sendMessage(makeParams('stream-followup-1'), serverContext);
    await workingSaving.promise;
    const stream = handler.sendMessageStream(
      followUp('stream-followup-2', executor.taskId, executor.contextId),
      serverContext
    );
    const firstFrame = stream.next();
    releaseWorking();
    const frames = [(await firstFrame).value as StreamResponse, ...(await drain(stream))];

    expect(frames.map((frame) => frame.payload?.$case)).toEqual(['task', 'statusUpdate']);
    expect(frameState(frames[1])).toBe(TaskState.TASK_STATE_COMPLETED);
    await firstTurn;
  });

  it('a follow-up after AUTH_REQUIRED saves, reports and pushes each event once', async () => {
    const taskEvents: TaskEventInfo[] = [];
    const pushed: StreamResponse[] = [];
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(artifactChunk(ctx.taskId, ctx.contextId, 'A', false));
        bus.publish(artifactChunk(ctx.taskId, ctx.contextId, 'B', true));
        // Another task's update is ignored: not saved, but streamed and pushed as on main.
        bus.publish(artifactChunk('unknown-task-id', ctx.contextId, 'ignored', false));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const recorder: A2APlugin = {
      name: 'task-event-recorder',
      onTaskEvent: (info) => {
        taskEvents.push(info);
      },
    };
    const handler = makeHandler(executor, { pushed, plugins: [recorder] });

    await handler.sendMessage(makeParams('once-1'), serverContext);
    const finalTask = (await handler.sendMessage(
      followUp('once-2', executor.taskId, executor.contextId),
      serverContext
    )) as Task;

    // Task=1, AUTH_REQUIRED=2, follow-up message=3, chunk A=4, chunk B=5, WORKING=6, COMPLETED=7.
    expect(finalTask.generation).toBe(7);
    expect(finalTask.timeline?.map((entry) => entry.generation)).toEqual([1, 2, 3, 6, 7]);
    expect(
      finalTask.artifacts?.[0].parts
        .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
        .join('')
    ).toBe('AB');
    expect(taskEvents).toHaveLength(7);
    expect(pushed).toHaveLength(7);
  });

  it('a follow-up stream trims its own Task frames and pushes, and the store keeps the history', async () => {
    const pushed: StreamResponse[] = [];
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const taskStore = new InMemoryTaskStore();
    const handler = makeHandler(executor, { taskStore, pushed });

    await handler.sendMessage(makeParams('trim-1'), serverContext);
    const params = followUp('trim-2', executor.taskId, executor.contextId);
    params.configuration = {
      acceptedOutputModes: [],
      returnImmediately: false,
      historyLength: 0,
      taskPushNotificationConfig: undefined,
    };
    const frames = await drain(handler.sendMessageStream(params, serverContext));

    // Task=1, AUTH_REQUIRED=2, follow-up message=3, Task(WORKING)=4, COMPLETED=5.
    expect(frames.map(frameGeneration)).toEqual([4, 5]);
    expect((frames[0].payload?.value as Task).history).toEqual([]);
    const pushedTasks = pushed.filter((response) => response.payload?.$case === 'task');
    expect((pushedTasks.at(-1)?.payload?.value as Task).history).toEqual([]);
    expect((await taskStore.load(executor.taskId, serverContext))?.history).toHaveLength(2);
  });

  it.each([
    { name: 'WORKING', pending: TaskState.TASK_STATE_WORKING },
    { name: 'INPUT_REQUIRED', pending: TaskState.TASK_STATE_INPUT_REQUIRED },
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
      const handler = makeHandler(executor, { taskStore });

      const send = handler.sendMessage(makeParams('pending-save'), serverContext);
      await saving.promise;
      // The event has left the bus but is still absent from the stored snapshot.
      const stream = subscribeTo(handler, executor);
      const snapshot = await stream.next();
      release.resolve();
      const frames = [snapshot.value as StreamResponse, ...(await drain(stream))];
      await send;

      const expected = [TaskState.TASK_STATE_SUBMITTED, pending];
      if (pending === TaskState.TASK_STATE_WORKING) {
        expected.push(TaskState.TASK_STATE_COMPLETED);
      }
      expect(frames.map(frameState)).toEqual(expected);
      expect(frames.map(frameGeneration)).toEqual(expected.map((_, i) => i + 1));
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
    const handler = makeHandler(executor, { taskStore, plugins: [plugin] });

    const firstTurn = handler.sendMessage(makeParams('retiring-1'), serverContext);
    await workingHook.promise;
    const resubscribe = subscribeTo(handler, executor);
    const frames: StreamResponse[] = [(await resubscribe.next()).value as StreamResponse];
    const secondTurn = handler.sendMessage(
      followUp('retiring-2', executor.taskId, executor.contextId),
      serverContext
    );
    hookGate.resolve();
    frames.push(...(await drain(resubscribe)));

    // INPUT_REQUIRED was published before the resubscriber attached and saved
    // after its snapshot, so it is never delivered: the gap reported in #888.
    expect(frames.map(frameState)).toEqual([
      TaskState.TASK_STATE_WORKING,
      TaskState.TASK_STATE_COMPLETED,
    ]);
    expect(((await firstTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(((await secondTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED
    );
  });

  it("rejects a follow-up whose turn would start after the previous turn's terminal status", async () => {
    const workingSaving = deferred();
    const workingGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_WORKING) {
        workingSaving.resolve();
        await workingGate.promise;
      }
    });
    const completedPublished = deferred();
    const finishFirstTurn = deferred();
    const executor = new ScriptedExecutor(
      async (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
        completedPublished.resolve();
        // Still unwinding when the follow-up arrives.
        await finishFirstTurn.promise;
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = makeHandler(executor, { taskStore });

    const firstTurn = handler.sendMessage(makeParams('late-follow-up-1'), serverContext);
    await workingSaving.promise;
    await completedPublished.promise;
    // The stored task is still SUBMITTED, so the follow-up's message is accepted,
    // but COMPLETED was published before it joined.
    const followUpResult = handler.sendMessage(
      followUp('late-follow-up-2', executor.taskId, executor.contextId),
      serverContext
    );
    const rejected = expect(followUpResult).rejects.toThrow(UnsupportedOperationError);
    workingGate.resolve();

    await rejected;
    expect(executor.turnsStarted).toBe(1);
    expect(((await firstTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    finishFirstTurn.resolve();
  });

  it('a follow-up that joins while INPUT_REQUIRED is saving is delivered after it, in order', async () => {
    const taskStore = new InMemoryTaskStore();
    const inputHook = deferred();
    const hookGate = deferred();
    const pushed: StreamResponse[] = [];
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
    const handler = makeHandler(executor, { taskStore, pushed, plugins: [plugin] });

    const firstTurn = handler.sendMessage(makeParams('order-1'), serverContext);
    await inputHook.promise;
    const resubscribe = subscribeTo(handler, executor);
    const snapshot = (await resubscribe.next()).value as StreamResponse;
    const secondTurn = handler.sendMessage(
      followUp('order-2', executor.taskId, executor.contextId),
      serverContext
    );
    // The follow-up's turn starts only after it has joined the drain.
    await vi.waitFor(() => expect(executor.turnsStarted).toBe(2));
    hookGate.resolve();
    const frames = await drain(resubscribe);
    await Promise.all([firstTurn, secondTurn]);

    // INPUT_REQUIRED was saved before the resubscriber attached, so the snapshot carries it.
    expect(frameState(snapshot)).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(frames.map(frameState)).toEqual([TaskState.TASK_STATE_COMPLETED]);
    expect(pushed.slice(-2).map(frameState)).toEqual([
      TaskState.TASK_STATE_INPUT_REQUIRED,
      TaskState.TASK_STATE_COMPLETED,
    ]);
  });

  it("a resubscriber on an idle bus gets the follow-up turn's saved events once each", async () => {
    const executor = new ScriptedExecutor(
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      },
      (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const busManager = new DefaultExecutionEventBusManager();
    const handler = makeHandler(executor, { busManager });
    await handler.sendMessage(makeParams('handover-1'), serverContext);
    // The executor has returned and the bus stays alive at INPUT_REQUIRED.
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));
    expect(busManager.getByTaskId(executor.taskId, serverContext)).toBeDefined();

    const resubscribe = subscribeTo(handler, executor);
    await resubscribe.next();
    await handler.sendMessage(
      followUp('handover-2', executor.taskId, executor.contextId),
      serverContext
    );
    const frames = await drain(resubscribe);

    expect(frames.map((frame) => [frame.payload?.$case, frameState(frame)])).toEqual([
      ['task', TaskState.TASK_STATE_WORKING],
      ['statusUpdate', TaskState.TASK_STATE_COMPLETED],
    ]);
    // Task=1, INPUT_REQUIRED=2, follow-up message=3, Task(WORKING)=4, COMPLETED=5.
    expect(frames.map(frameGeneration)).toEqual([4, 5]);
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
    const handler = makeHandler(executor, { taskStore });

    const stream = handler.sendMessageStream(makeParams('cancel-error-1'), serverContext);
    await stream.next();
    await workingSaving.promise;
    const canceling = cancel(handler, executor);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    workingGate.resolve();

    await expect(canceling).resolves.toMatchObject({
      status: { state: TaskState.TASK_STATE_CANCELED },
    });
    await expect(stream.next()).rejects.toThrow('transient store error');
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
    const handler = makeHandler(executor, { taskStore });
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
    const handler = makeHandler(executor, { taskStore });

    // Non-blocking: the caller leaves with the WORKING task, so the failure is unattended.
    const params = nonBlocking(makeParams('failed-drain-1'));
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

  it('a resubscriber gets an event that failed to save before the saved events after it', async () => {
    const publishAuth = deferred();
    const authSaving = deferred();
    const authGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED) {
        authSaving.resolve();
        await authGate.promise;
        throw new Error('AUTH_REQUIRED save failed');
      }
    });
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      await publishAuth.promise;
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_AUTH_REQUIRED));
    });
    const handler = makeHandler(executor, { taskStore });

    const stream = handler.sendMessageStream(makeParams('failed-order-1'), serverContext);
    await stream.next();
    const streamFails = expect(stream.next()).rejects.toThrow('AUTH_REQUIRED save failed');
    const resubscribe = subscribeTo(handler, executor);
    await resubscribe.next();
    publishAuth.resolve();
    await authSaving.promise;
    // The cancel joins while AUTH_REQUIRED is failing to save, so CANCELED is saved after it.
    const canceling = cancel(handler, executor);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    authGate.resolve();
    await streamFails;
    await canceling;

    // The unsaved AUTH_REQUIRED comes first, then CANCELED as saved (Task=1, CANCELED=2).
    const frames = await drain(resubscribe);
    expect(frames.map((frame) => [frameState(frame), frameGeneration(frame)])).toEqual([
      [TaskState.TASK_STATE_AUTH_REQUIRED, undefined],
      [TaskState.TASK_STATE_CANCELED, 2],
    ]);
  });

  it('saves FAILED when the request that owns a failed event has left, even if a stream got the error', async () => {
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_COMPLETED) {
        throw new Error('COMPLETED save failed');
      }
    });
    const finishFirstTurn = deferred();
    const executor = new ScriptedExecutor(
      async (bus, ctx) => {
        bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        await finishFirstTurn.promise;
      },
      (bus, ctx) => {
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
        bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
      }
    );
    const handler = makeHandler(executor, { taskStore });
    const stream = handler.sendMessageStream(makeParams('attended-1'), serverContext);
    await stream.next();
    await stream.next();
    const streamOutcome = drain(stream).catch((streamError: Error) => streamError);

    // A non-blocking follow-up leaves at its first event; COMPLETED then fails in its slice.
    await handler.sendMessage(
      nonBlocking(followUp('attended-2', executor.taskId, executor.contextId)),
      serverContext
    );

    // The open stream gets the error, and the task doesn't stay WORKING with nothing running.
    expect(((await streamOutcome) as Error).message).toBe('COMPLETED save failed');
    await vi.waitFor(async () =>
      expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
        TaskState.TASK_STATE_FAILED
      )
    );
    finishFirstTurn.resolve();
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
    const handler = makeHandler(executor, { taskStore, busManager });
    await handler.sendMessage(makeParams('cancel-refused-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    // The cancel joins the idle bus, then a non-blocking follow-up joins and returns.
    const canceling = cancel(handler, executor);
    await cancelEntered.promise;
    const nonBlockingParams = nonBlocking(
      followUp('cancel-refused-2', executor.taskId, executor.contextId)
    );
    await handler.sendMessage(nonBlockingParams, serverContext);
    cancelGate.resolve();
    await expect(canceling).rejects.toThrow('cancel refused');

    finishFollowUp.resolve();
    await vi.waitFor(async () =>
      expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
        TaskState.TASK_STATE_COMPLETED
      )
    );
  });

  it('a cancel that joins while INPUT_REQUIRED is saving saves CANCELED once, after it', async () => {
    const inputSaving = deferred();
    const saveGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        inputSaving.resolve();
        await saveGate.promise;
      }
    });
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    const handler = makeHandler(executor, { taskStore });

    const firstTurn = handler.sendMessage(makeParams('saving-cancel-1'), serverContext);
    await inputSaving.promise;
    const canceling = cancel(handler, executor);
    saveGate.resolve();

    expect(((await firstTurn) as Task).status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    // Task=1, INPUT_REQUIRED=2, CANCELED=3.
    expect(await canceling).toMatchObject({
      status: { state: TaskState.TASK_STATE_CANCELED },
      generation: 3,
    });
  });

  it('a cancel the executor only flags, sent while INPUT_REQUIRED is saving, does not hang', async () => {
    const inputSaving = deferred();
    const saveGate = deferred();
    const finishTurn = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        inputSaving.resolve();
        await saveGate.promise;
      }
    });
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      // Still cleaning up when the cancel arrives.
      await finishTurn.promise;
    });
    // Flags the task for the running turn and publishes nothing.
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
    };
    const handler = makeHandler(executor, { taskStore });

    const sending = handler.sendMessage(makeParams('flag-cancel-1'), serverContext);
    await inputSaving.promise;
    const canceling = cancel(handler, executor).catch((cancelError: Error) => cancelError);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    saveGate.resolve();
    await sending;
    finishTurn.resolve();

    const outcome = await settlesWithin(canceling, 2_000);
    expect(outcome).not.toBe('pending');
    // Nothing was canceled: the task stays at INPUT_REQUIRED.
    expect((outcome as Error).message).toContain('Task not cancelable');
  });

  it('a cancel the executor only flags, after a failed save stopped the drain, saves the CANCELED that follows', async () => {
    let failNextWorking = true;
    const taskStore = new HookedTaskStore(async (task) => {
      if (failNextWorking && task.status?.state === TaskState.TASK_STATE_WORKING) {
        failNextWorking = false;
        throw new Error('transient store error');
      }
    });
    const flagged = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      // Like the cancellable-agent sample: the turn checks its flag between steps.
      await flagged.promise;
      await sleep(5);
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_CANCELED));
    });
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      flagged.resolve();
    };
    const handler = makeHandler(executor, { taskStore });

    const stream = handler.sendMessageStream(makeParams('flag-after-failure-1'), serverContext);
    await stream.next();
    // The stream gets the error, so nothing saves FAILED, and the turn keeps running.
    await expect(stream.next()).rejects.toThrow('transient store error');

    const outcome = await settlesWithin(cancel(handler, executor), 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Task).status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it('a flag-only cancel does not hang when the INPUT_REQUIRED it joined during fails to save', async () => {
    const inputSaving = deferred();
    const saveGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        inputSaving.resolve();
        await saveGate.promise;
        throw new Error('INPUT_REQUIRED save failed');
      }
    });
    const finishTurn = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      // Still unwinding when the cancel arrives.
      await finishTurn.promise;
    });
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
    };
    const handler = makeHandler(executor, { taskStore });

    const stream = handler.sendMessageStream(makeParams('flag-input-fails-1'), serverContext);
    await stream.next();
    const streamFails = expect(stream.next()).rejects.toThrow('INPUT_REQUIRED save failed');
    await inputSaving.promise;
    const canceling = cancel(handler, executor).catch((cancelError: Error) => cancelError);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    saveGate.resolve();
    await streamFails;
    finishTurn.resolve();

    const outcome = await settlesWithin(canceling, 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Error).message).toBe('INPUT_REQUIRED save failed');
  });

  it('a refused cancel on a fresh drain does not mark the task FAILED for the other cancel', async () => {
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) {
        throw new Error('CANCELED save failed');
      }
    });
    const firstCancelEntered = deferred();
    const refuseFirst = deferred();
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    // The first call is refused; the second publishes CANCELED itself.
    executor.cancelTask = async (taskId, bus) => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 1) {
        firstCancelEntered.resolve();
        await refuseFirst.promise;
        throw new Error('cancel refused');
      }
      bus.publish(statusEvent(taskId, executor.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(taskId, executor.contextId, TaskState.TASK_STATE_CANCELED));
    };
    const handler = makeHandler(executor, { taskStore });
    await handler.sendMessage(makeParams('sibling-cancel-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    // Both cancels join the idle bus's fresh drain; the first is refused and leaves.
    const firstCancel = cancel(handler, executor);
    await firstCancelEntered.promise;
    const secondCancel = cancel(handler, executor);
    const secondFails = expect(secondCancel).rejects.toThrow('CANCELED save failed');
    refuseFirst.resolve();
    await expect(firstCancel).rejects.toThrow('cancel refused');
    await secondFails;

    // The second cancel was waiting and got the error, so nothing marks the task FAILED.
    await sleep(10);
    expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
      TaskState.TASK_STATE_WORKING
    );
  });

  it('two flag-only cancels that joined while INPUT_REQUIRED saved do not hang after the turn publishes more', async () => {
    const inputSaving = deferred();
    const saveGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        inputSaving.resolve();
        await saveGate.promise;
      }
    });
    const publishArtifact = deferred();
    const finishTurn = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      await publishArtifact.promise;
      bus.publish(artifactChunk(ctx.taskId, ctx.contextId, 'late', false));
      await finishTurn.promise;
    });
    // Both calls only flag the turn; the first returns after the turn's artifact is saved.
    const firstCancelGate = deferred();
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 1) {
        await firstCancelGate.promise;
      }
    };
    const artifactSaved = deferred();
    const plugin: A2APlugin = {
      name: 'artifact-saved',
      onTaskEvent: (info) => {
        if (info.event?.kind === 'artifactUpdate') {
          artifactSaved.resolve();
        }
      },
    };
    const handler = makeHandler(executor, { taskStore, plugins: [plugin] });

    const sending = handler.sendMessage(makeParams('two-flags-1'), serverContext);
    await inputSaving.promise;
    const firstCancel = cancel(handler, executor).catch((cancelError: Error) => cancelError);
    const secondCancel = cancel(handler, executor).catch((cancelError: Error) => cancelError);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(2));
    saveGate.resolve();
    await sending;
    // The artifact is saved while the first cancel's executor call is still running.
    publishArtifact.resolve();
    await artifactSaved.promise;
    firstCancelGate.resolve();
    finishTurn.resolve();

    const outcomes = await settlesWithin(Promise.all([firstCancel, secondCancel]), 2_000);
    expect(outcomes).not.toBe('pending');
    // Nothing was canceled: the task stays at INPUT_REQUIRED, as on main.
    for (const outcome of outcomes as Error[]) {
      expect(outcome.message).toContain('Task not cancelable');
    }
  });

  it('a refused cancel whose slice got an event stops keeping the drain going', async () => {
    const inputSaving = deferred();
    const saveGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        inputSaving.resolve();
        await saveGate.promise;
      }
    });
    const publishArtifact = deferred();
    const finishTurn = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
      await publishArtifact.promise;
      bus.publish(artifactChunk(ctx.taskId, ctx.contextId, 'late', false));
      await finishTurn.promise;
    });
    // The first call only flags the turn; the second is refused after the artifact.
    const refuseSecond = deferred();
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 2) {
        await refuseSecond.promise;
        throw new Error('cancel refused');
      }
    };
    const artifactSaved = deferred();
    const plugin: A2APlugin = {
      name: 'artifact-saved',
      onTaskEvent: (info) => {
        if (info.event?.kind === 'artifactUpdate') {
          artifactSaved.resolve();
        }
      },
    };
    const handler = makeHandler(executor, { taskStore, plugins: [plugin] });

    const sending = handler.sendMessage(makeParams('refused-late-1'), serverContext);
    await inputSaving.promise;
    const firstCancel = cancel(handler, executor).catch((cancelError: Error) => cancelError);
    const secondCancel = cancel(handler, executor);
    const secondRefused = expect(secondCancel).rejects.toThrow('cancel refused');
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(2));
    saveGate.resolve();
    await sending;
    publishArtifact.resolve();
    await artifactSaved.promise;
    refuseSecond.resolve();
    await secondRefused;
    finishTurn.resolve();

    const outcome = await settlesWithin(firstCancel, 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Error).message).toContain('Task not cancelable');
  });

  it('a flag-only cancel waiting on a fresh drain keeps it when a second cancel is refused', async () => {
    let failNextWorking = true;
    const taskStore = new HookedTaskStore(async (task) => {
      if (failNextWorking && task.status?.state === TaskState.TASK_STATE_WORKING) {
        failNextWorking = false;
        throw new Error('transient store error');
      }
    });
    const flagged = deferred();
    const secondCancelEntered = deferred();
    const refuseSecond = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      await flagged.promise;
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_CANCELED));
    });
    // The first call only flags the turn; the second is refused.
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 2) {
        secondCancelEntered.resolve();
        await refuseSecond.promise;
        throw new Error('cancel refused');
      }
    };
    const handler = makeHandler(executor, { taskStore });

    const stream = handler.sendMessageStream(makeParams('two-cancels-1'), serverContext);
    await stream.next();
    // The stream gets the error, so the drain stops and the turn keeps running.
    await expect(stream.next()).rejects.toThrow('transient store error');

    // The first cancel starts a fresh drain and waits; the second joins it and is
    // refused before the turn publishes CANCELED.
    const firstCancel = cancel(handler, executor);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    const secondCancel = cancel(handler, executor);
    const secondRefused = expect(secondCancel).rejects.toThrow('cancel refused');
    await secondCancelEntered.promise;
    refuseSecond.resolve();
    await secondRefused;
    flagged.resolve();

    const outcome = await settlesWithin(firstCancel, 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Task).status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });
  it('a flag-only cancel that joined during a failed save gets the store error, as on main', async () => {
    const workingSaving = deferred();
    const workingGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_WORKING) {
        workingSaving.resolve();
        await workingGate.promise;
        throw new Error('WORKING save failed');
      }
    });
    const flagged = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      await flagged.promise;
    });
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      flagged.resolve();
    };
    const handler = makeHandler(executor, { taskStore });

    // A stream stays attached, so the failed save is reported instead of saving FAILED.
    const stream = handler.sendMessageStream(makeParams('flag-store-error-1'), serverContext);
    await stream.next();
    const streamFails = expect(stream.next()).rejects.toThrow('WORKING save failed');
    await workingSaving.promise;
    // The cancel joins while WORKING is being saved, and that save then fails. A
    // flag-only cancel doesn't keep the drain going past the failure, so it gets
    // the store error instead of waiting on events nobody saves.
    const canceling = cancel(handler, executor);
    const cancelFails = expect(canceling).rejects.toThrow('WORKING save failed');
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(1));
    workingGate.resolve();

    await streamFails;
    await cancelFails;
  });
  it('saves FAILED when the turn a cancel joined has no caller left and its CANCELED fails to save', async () => {
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) {
        throw new Error('CANCELED save failed');
      }
    });
    const flagged = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      await flagged.promise;
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_CANCELED));
    });
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      flagged.resolve();
    };
    const handler = makeHandler(executor, { taskStore });

    // The turn's caller returns at once, so nobody waits on the turn.
    await handler.sendMessage(nonBlocking(makeParams('owner-left-1')), serverContext);
    await vi.waitFor(async () =>
      expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
        TaskState.TASK_STATE_WORKING
      )
    );

    // The cancel takes over the turn's scope; the turn's CANCELED then fails to save.
    await expect(cancel(handler, executor)).rejects.toThrow('CANCELED save failed');
    // Whether to save FAILED follows the turn's caller, as on main, not the cancel's.
    await vi.waitFor(async () =>
      expect((await taskStore.load(executor.taskId, serverContext))?.status?.state).toBe(
        TaskState.TASK_STATE_FAILED
      )
    );
  });

  it("a cancel that joins a running turn leaves the turn's events in the turn's context", async () => {
    const savedBy: string[] = [];
    const taskStore = new ContextRecordingTaskStore(savedBy);
    const finishTurn = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      await finishTurn.promise;
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_CANCELED));
    });
    // Flags the task; the running turn publishes CANCELED itself.
    executor.cancelTask = async () => {
      executor.cancelCalls += 1;
      finishTurn.resolve();
    };
    const handler = makeHandler(executor, { taskStore });
    const turnContext = new ServerCallContext({ state: new Map([['request', 'turn']]) });
    const cancelContext = new ServerCallContext({ state: new Map([['request', 'cancel']]) });

    const nonBlockingParams = nonBlocking(makeParams('turn-context-1'));
    await handler.sendMessage(nonBlockingParams, turnContext);
    await handler.cancelTask({ id: executor.taskId, tenant: '', metadata: {} }, cancelContext);

    expect(savedBy).toEqual(['turn', 'turn']);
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
    const handler = makeHandler(executor, { taskStore });
    await handler.sendMessage(makeParams('double-cancel-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    const firstCancel = cancel(handler, executor);
    await canceledSaving.promise;
    const secondCancel = cancel(handler, executor);
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(2));
    saveGate.resolve();

    const results = await settlesWithin(Promise.all([firstCancel, secondCancel]), 2_000);
    expect(results).not.toBe('pending');
    // Task(WORKING)=2, INPUT_REQUIRED=3, CANCELED=4, saved once.
    expect((results as Task[]).map((task) => [task.status?.state, task.generation])).toEqual([
      [TaskState.TASK_STATE_CANCELED, 4],
      [TaskState.TASK_STATE_CANCELED, 4],
    ]);
  });

  it('both cancels get the store error when saving CANCELED fails', async () => {
    const cancelEntered = deferred();
    const cancelGate = deferred();
    const taskStore = new HookedTaskStore(async (task) => {
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) {
        throw new Error('store down');
      }
    });
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    executor.cancelTask = async (taskId, bus) => {
      executor.cancelCalls += 1;
      if (executor.cancelCalls === 1) {
        cancelEntered.resolve();
        await cancelGate.promise;
        bus.publish(statusEvent(taskId, executor.contextId, TaskState.TASK_STATE_CANCELED));
      }
    };
    const handler = makeHandler(executor, { taskStore });
    await handler.sendMessage(makeParams('cancel-error-both-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    const firstCancel = cancel(handler, executor);
    const firstFails = expect(firstCancel).rejects.toThrow('store down');
    await cancelEntered.promise;
    // The second cancel joins later, and its executor call publishes nothing with no
    // execution running, so the server publishes CANCELED for it. Saving that fails,
    // and the first cancel, which joined earlier, gets the error too.
    const secondCancel = cancel(handler, executor);
    const secondFails = expect(secondCancel).rejects.toThrow('store down');
    await vi.waitFor(() => expect(executor.cancelCalls).toBe(2));
    cancelGate.resolve();

    await firstFails;
    await secondFails;
  });

  it('a refused cancel that joined while INPUT_REQUIRED was saving lets the drain stop there', async () => {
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
    const busManager = new DefaultExecutionEventBusManager();
    const handler = makeHandler(executor, { taskStore, busManager });

    const sending = handler.sendMessage(makeParams('refused-cancel-1'), serverContext);
    await inputSaving.promise;
    // The cancel joins while INPUT_REQUIRED is saving, so the drain doesn't stop there.
    const canceling = cancel(handler, executor);
    await cancelEntered.promise;
    saveGate.resolve();
    await sending;
    cancelGate.resolve();
    await expect(canceling).rejects.toThrow('cancel refused');

    await expectEventAfterTurnUnsaved(handler, busManager, executor);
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
    const handler = makeHandler(executor, { taskStore: new SlowLoadStore() });
    await handler.sendMessage(makeParams('stale-cancel-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));

    // The late cancel reads INPUT_REQUIRED, then waits while the other cancel completes.
    gateNextLoad = true;
    const lateCancel = cancel(handler, executor);
    await vi.waitFor(() => expect(gateNextLoad).toBe(false));
    await cancel(handler, executor);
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
    const handler = makeHandler(executor, { busManager });
    await handler.sendMessage(makeParams('refused-idle-1'), serverContext);
    await vi.waitFor(() => expect(executor.turnsFinished).toBe(1));
    const bus = busManager.getByTaskId(executor.taskId, serverContext)!;
    const resubscribe = subscribeTo(handler, executor);
    await resubscribe.next();

    try {
      await cancel(handler, executor);
    } catch {
      // Published as soon as the caller resumes: the resubscriber must not miss it.
      bus.publish(statusEvent(executor.taskId, executor.contextId, TaskState.TASK_STATE_COMPLETED));
    }

    const frames = await settlesWithin(drain(resubscribe), 2_000);
    expect(frames).not.toBe('pending');
    expect((frames as StreamResponse[]).map(frameState)).toEqual([TaskState.TASK_STATE_COMPLETED]);
  });

  it('a refused cancel that joined during a failed save lets the drain stop', async () => {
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
    const busManager = new DefaultExecutionEventBusManager();
    const handler = makeHandler(executor, { taskStore, busManager });

    const stream = handler.sendMessageStream(makeParams('failed-then-refused-1'), serverContext);
    await stream.next();
    const streamFails = expect(stream.next()).rejects.toThrow('AUTH_REQUIRED save failed');
    await authSaving.promise;
    // The cancel joins while the AUTH_REQUIRED save is failing, so the drain carries on for it.
    const canceling = cancel(handler, executor);
    await cancelEntered.promise;
    authGate.resolve();
    await streamFails;
    cancelGate.resolve();
    await expect(canceling).rejects.toThrow('cancel refused');

    await expectEventAfterTurnUnsaved(handler, busManager, executor);
  });
});

/**
 * Publishes COMPLETED on the task's bus, as an executor could after its turn,
 * and checks that a resubscriber gets it unsaved: with no request running and
 * the drain stopped, nothing saves it.
 */
async function expectEventAfterTurnUnsaved(
  handler: DefaultRequestHandler,
  busManager: DefaultExecutionEventBusManager,
  executor: ScriptedExecutor
): Promise<void> {
  const resubscribe = subscribeTo(handler, executor);
  await resubscribe.next();
  busManager
    .getByTaskId(executor.taskId, serverContext)!
    .publish(statusEvent(executor.taskId, executor.contextId, TaskState.TASK_STATE_COMPLETED));
  const frame = (await resubscribe.next()).value as StreamResponse;
  const update = frame.payload?.value as TaskStatusUpdateEvent;
  await resubscribe.return();
  expect(update.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  // A saved event would carry a server-assigned generation.
  expect(update.generation).toBeUndefined();
}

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
