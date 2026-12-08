import { describe, expect, it } from 'vitest';

import { DefaultRequestHandler, InMemoryTaskStore, TaskStore } from '../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../src/server/events/execution_event_bus.js';
import { DefaultExecutionEventBusManager } from '../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../src/server/context.js';
import { RequestContext } from '../../src/server/agent_execution/request_context.js';
import { AgentExecutor } from '../../src/server/agent_execution/agent_executor.js';
import {
  ListTasksRequest,
  ListTasksResponse,
  StreamResponse,
  Task,
  TaskState,
} from '../../src/types/pb/a2a.js';
import { settlesWithin, sleep } from './support/delaying.js';
import { agentCard, makeParams } from './support/fixtures.js';

// Cases from the #858 review: stores that don't copy or don't keep
// `generation`, failures while saving, and executors that throw synchronously.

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

describe('shared persistence drain: review cases', () => {
  const serverContext = new ServerCallContext();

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

/** Store that runs `beforeSave` before each save, letting it throw or pause. */
class HookedTaskStore extends InMemoryTaskStore {
  constructor(private readonly beforeSave: (task: Task) => Promise<void>) {
    super();
  }
  async save(task: Task, context: ServerCallContext): Promise<void> {
    await this.beforeSave(task);
    await super.save(task, context);
  }
}
