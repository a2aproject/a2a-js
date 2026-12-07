import { describe, expect, it } from 'vitest';

import { DefaultRequestHandler, InMemoryTaskStore, TaskStore } from '../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../src/server/events/execution_event_bus.js';
import { DefaultExecutionEventBusManager } from '../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../src/server/context.js';
import { RequestContext } from '../../src/server/agent_execution/request_context.js';
import { AgentExecutor } from '../../src/server/agent_execution/agent_executor.js';
import type { A2APlugin, TaskEventInfo } from '../../src/plugins/index.js';
import {
  ListTasksRequest,
  ListTasksResponse,
  StreamResponse,
  Task,
  TaskState,
} from '../../src/types/pb/a2a.js';
import { settlesWithin, sleep } from './support/delaying.js';
import { agentCard, makeParams } from './support/fixtures.js';

// Scenarios from the single-drain review: follow-ups and resubscribers that
// join a bus while earlier events are still being saved. Follow-ups to a
// running task are allowed by the spec (§3.3, §4.1.3, §7.6.1).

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

const frameState = (frame: StreamResponse): TaskState | undefined =>
  frame.payload?.$case === 'task' || frame.payload?.$case === 'statusUpdate'
    ? frame.payload.value.status?.state
    : undefined;

/** Executor whose turns are scripted per call, in order. */
class ScriptedExecutor implements AgentExecutor {
  public taskId = '';
  public contextId = '';
  private turn = 0;
  private readonly turns: ((bus: ExecutionEventBus, ctx: RequestContext) => Promise<void> | void)[];

  constructor(...turns: ((bus: ExecutionEventBus, ctx: RequestContext) => Promise<void> | void)[]) {
    this.turns = turns;
  }

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    this.taskId = ctx.taskId;
    this.contextId = ctx.contextId;
    await this.turns[this.turn++]?.(bus, ctx);
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    bus.publish(statusEvent(taskId, this.contextId, TaskState.TASK_STATE_CANCELED));
  }
}

describe('single persistence drain: follow-ups and resubscribers', () => {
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

    const firstTurn = handler.sendMessage(makeParams('j1-blocking-1'), serverContext);
    await workingSaving.promise;
    // The follow-up's message lands before AUTH_REQUIRED is saved, so it joins with that event pending.
    const secondTurn = handler.sendMessage(
      followUp('j1-blocking-2', executor.taskId, executor.contextId),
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

    const firstTurn = handler.sendMessage(makeParams('j1-stream-1'), serverContext);
    await workingSaving.promise;
    const stream = handler.sendMessageStream(
      followUp('j1-stream-2', executor.taskId, executor.contextId),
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

    const firstTurn = handler.sendMessage(makeParams('s1-1'), serverContext);
    await workingHook.promise;
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    const frames: StreamResponse[] = [(await resubscribe.next()).value as StreamResponse];
    const secondTurn = handler.sendMessage(
      followUp('s1-2', executor.taskId, executor.contextId),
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

  it('a slow resubscriber gets each frame as it was, even when the store returns live objects', async () => {
    const taskStore = new LiveObjectTaskStore();
    const executorGate = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      await executorGate.promise;
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
    });
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const sending = handler.sendMessage(makeParams('j5-1'), serverContext);
    await sleep(10);
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    await resubscribe.next();
    executorGate.resolve();
    await sending;
    // Read only after the task completed, so any shared object has changed.
    const frames: StreamResponse[] = [];
    for await (const frame of resubscribe) {
      frames.push(frame);
    }

    expect(frames.map((frame) => [frame.payload?.$case, frameState(frame)])).toEqual([
      ['task', TaskState.TASK_STATE_WORKING],
      ['statusUpdate', TaskState.TASK_STATE_COMPLETED],
    ]);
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
    await sleep(10);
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
    const handler = new DefaultRequestHandler(agentCard, new InMemoryTaskStore(), executor);
    await handler.sendMessage(makeParams('handover-1'), serverContext);
    // Let the executor return so the bus is idle at INPUT_REQUIRED.
    await sleep(5);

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
    await sleep(0);
    workingGate.resolve();

    await expect(canceling).resolves.toMatchObject({
      status: { state: TaskState.TASK_STATE_CANCELED },
    });
    await expect(stream.next()).rejects.toThrow('transient store error');
  });

  it('a resubscriber gets every live frame from a store that does not keep generation', async () => {
    const taskStore = new GenerationDroppingTaskStore();
    const executorGate = deferred();
    const executor = new ScriptedExecutor(async (bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      await executorGate.promise;
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_COMPLETED));
    });
    const handler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const sending = handler.sendMessage(makeParams('j2-1'), serverContext);
    await sleep(10);
    const resubscribe = handler.resubscribe({ id: executor.taskId, tenant: '' }, serverContext);
    await resubscribe.next();
    executorGate.resolve();
    const frames: StreamResponse[] = [];
    for await (const frame of resubscribe) {
      frames.push(frame);
    }
    await sending;

    expect(frames.map(frameState)).toEqual([
      TaskState.TASK_STATE_WORKING,
      TaskState.TASK_STATE_COMPLETED,
    ]);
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

    const sending = sendingHandler.sendMessage(makeParams('j7-1'), serverContext);
    await sleep(10);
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

    await handler.sendMessage(makeParams('j4-1'), firstContext);
    savedBy.length = 0;
    await handler.sendMessage(followUp('j4-2', executor.taskId, executor.contextId), secondContext);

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
    const params = makeParams('j6-1');
    params.configuration = {
      acceptedOutputModes: [],
      returnImmediately: true,
      taskPushNotificationConfig: undefined,
    };
    await handler.sendMessage(params, serverContext);
    await authSaving.promise;

    // The follow-up's message lands right after the failed save, then it joins.
    const followUpResult = handler.sendMessage(
      followUp('j6-2', executor.taskId, executor.contextId),
      serverContext
    );
    authGate.resolve();
    await failedSaving.promise;
    await sleep(10);
    failedGate.resolve();

    const outcome = await settlesWithin(followUpResult, 2_000);
    expect(outcome).not.toBe('pending');
    expect((outcome as Task).status?.state).toBe(TaskState.TASK_STATE_FAILED);
  });

  it('an execute that throws synchronously fails the turn and releases the bus', async () => {
    const busManager = new DefaultExecutionEventBusManager();
    const executor = new ScriptedExecutor((bus, ctx) => {
      bus.publish(taskEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(statusEvent(ctx.taskId, ctx.contextId, TaskState.TASK_STATE_INPUT_REQUIRED));
    });
    const handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      executor,
      busManager
    );
    await handler.sendMessage(makeParams('j3-1'), serverContext);
    executor.execute = () => {
      throw new Error('thrown before returning a promise');
    };

    const result = (await handler.sendMessage(
      followUp('j3-2', executor.taskId, executor.contextId),
      serverContext
    )) as Task;

    expect(result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(busManager.getByTaskId(executor.taskId, serverContext)).toBeUndefined();
  });

  it('a streaming execute that throws synchronously ends the stream with FAILED', async () => {
    const executor = new ScriptedExecutor();
    executor.execute = () => {
      throw new Error('thrown before returning a promise');
    };
    const handler = new DefaultRequestHandler(agentCard, new InMemoryTaskStore(), executor);

    const frames: StreamResponse[] = [];
    for await (const frame of handler.sendMessageStream(makeParams('j3-stream'), serverContext)) {
      frames.push(frame);
    }

    expect(frames.map(frameState).at(-1)).toBe(TaskState.TASK_STATE_FAILED);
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
