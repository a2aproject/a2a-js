import { describe, it, expect, vi } from 'vitest';

import { DefaultRequestHandler, InMemoryTaskStore } from '../../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../../src/server/events/execution_event_bus.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { RequestContext } from '../../../src/server/agent_execution/request_context.js';
import { TaskGenerationMismatchError } from '../../../src/errors/index.js';
import {
  AgentCard,
  Message,
  Role,
  SendMessageRequest,
  Task,
  TaskState,
} from '../../../src/types/pb/a2a.js';

const context = new ServerCallContext({ requestedVersion: '1.1' });

const agentCard: AgentCard = {
  name: 'Generation match agent',
  description: '',
  version: '1.0.0',
  provider: undefined,
  documentationUrl: '',
  supportedInterfaces: [
    { url: 'http://localhost/a2a', protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.1' },
  ],
  capabilities: { extensions: [], streaming: true, pushNotifications: false },
  securitySchemes: {},
  securityRequirements: [],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [],
  signatures: [],
};

function message(text: string, task?: Task): Message {
  return {
    messageId: `msg-${text}`,
    role: Role.ROLE_USER,
    parts: [{ content: { $case: 'text', value: text }, mediaType: '', filename: '', metadata: {} }],
    contextId: task?.contextId ?? '',
    taskId: task?.id ?? '',
    extensions: [],
    metadata: {},
    referenceTaskIds: [],
  };
}

function send(text: string, task?: Task, ifGenerationMatch?: number): SendMessageRequest {
  return {
    tenant: '',
    message: message(text, task),
    configuration: {
      acceptedOutputModes: [],
      taskPushNotificationConfig: undefined,
      returnImmediately: false,
      ifGenerationMatch,
    },
    metadata: {},
  };
}

/** Agent that creates a task waiting for input, and answers every later message the same way. */
const inputRequiredAgent = {
  async execute(rc: RequestContext, bus: ExecutionEventBus): Promise<void> {
    if (!rc.task) {
      bus.publish(
        AgentEvent.task({
          id: rc.taskId,
          contextId: rc.contextId,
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
    }
    bus.publish(
      AgentEvent.statusUpdate({
        taskId: rc.taskId,
        contextId: rc.contextId,
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
        metadata: {},
      })
    );
  },
  cancelTask: async () => {},
};

async function waitingTask(handler: DefaultRequestHandler): Promise<Task> {
  return (await handler.sendMessage(send('start'), context)) as Task;
}

describe('SendMessageConfiguration.ifGenerationMatch', () => {
  it('accepts a follow-up whose ifGenerationMatch is the current generation', async () => {
    const handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      inputRequiredAgent
    );
    const task = await waitingTask(handler);

    const result = (await handler.sendMessage(
      send('more', task, task.generation),
      context
    )) as Task;

    expect(result.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(result.generation).toBe(task.generation! + 2);
  });

  it('rejects a stale ifGenerationMatch with the current and expected generations', async () => {
    const taskStore = new InMemoryTaskStore();
    const handler = new DefaultRequestHandler(agentCard, taskStore, inputRequiredAgent);
    const task = await waitingTask(handler);
    await handler.sendMessage(send('more', task), context);
    const current = (await taskStore.load(task.id, context))!;

    const sending = handler.sendMessage(send('stale', task, task.generation), context);

    await expect(sending).rejects.toBeInstanceOf(TaskGenerationMismatchError);
    await expect(sending).rejects.toMatchObject({
      reason: 'TASK_GENERATION_MISMATCH',
      message: `Task generation mismatch: expected ${task.generation} but current generation is ${current.generation}`,
      metadata: {
        taskId: task.id,
        expectedGeneration: String(task.generation),
        currentGeneration: String(current.generation),
      },
    });
    // Nothing was appended, and the agent never saw the message.
    expect(await taskStore.load(task.id, context)).toEqual(current);
  });

  it('rejects before the agent runs, on a stream too', async () => {
    const execute = vi.fn(inputRequiredAgent.execute);
    const handler = new DefaultRequestHandler(agentCard, new InMemoryTaskStore(), {
      ...inputRequiredAgent,
      execute,
    });
    const task = await waitingTask(handler);
    execute.mockClear();

    const stream = handler.sendMessageStream(send('stale', task, task.generation! - 1), context);

    await expect(stream.next()).rejects.toBeInstanceOf(TaskGenerationMismatchError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('is ignored when the message creates a task', async () => {
    const handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      inputRequiredAgent
    );

    const result = (await handler.sendMessage(send('start', undefined, 42), context)) as Task;

    expect(result.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
  });

  it('matches generation 0 on a task stored before v1.1', async () => {
    const taskStore = new InMemoryTaskStore();
    const handler = new DefaultRequestHandler(agentCard, taskStore, inputRequiredAgent);
    const task = await waitingTask(handler);
    await taskStore.save({ ...task, generation: undefined, timeline: undefined }, context);

    const result = (await handler.sendMessage(send('more', task, 0), context)) as Task;

    expect(result.generation).toBe(2);
  });

  describe('with a store that implements saveIfGenerationMatches', () => {
    it('saves the follow-up through it, with the generation it loaded', async () => {
      const taskStore = new InMemoryTaskStore();
      const handler = new DefaultRequestHandler(agentCard, taskStore, inputRequiredAgent);
      const task = await waitingTask(handler);
      const compareAndSet = vi.spyOn(taskStore, 'saveIfGenerationMatches');
      const save = vi.spyOn(taskStore, 'save');

      await handler.sendMessage(send('more', task, task.generation), context);

      expect(compareAndSet).toHaveBeenCalledTimes(1);
      expect(compareAndSet.mock.calls[0][1]).toBe(task.generation);
      expect(compareAndSet.mock.calls[0][0].generation).toBe(task.generation! + 1);
      // The agent's own events still go through save().
      expect(save).toHaveBeenCalled();
    });

    it('rejects when another process changes the task between the load and the save', async () => {
      const taskStore = new InMemoryTaskStore();
      const handler = new DefaultRequestHandler(agentCard, taskStore, inputRequiredAgent);
      const task = await waitingTask(handler);
      const realLoad = taskStore.load.bind(taskStore);
      let raced = false;
      vi.spyOn(taskStore, 'load').mockImplementation(async (taskId, ctx) => {
        const loaded = await realLoad(taskId, ctx);
        if (!raced && loaded) {
          // Another server process saves the task right after this load, which
          // this process's lock can't see.
          raced = true;
          await taskStore.save({ ...loaded, generation: (loaded.generation ?? 0) + 1 }, ctx);
        }
        return loaded;
      });

      const sending = handler.sendMessage(send('more', task, task.generation), context);

      await expect(sending).rejects.toMatchObject({
        metadata: {
          expectedGeneration: String(task.generation),
          currentGeneration: String(task.generation! + 1),
        },
      });
      expect((await realLoad(task.id, context))?.history).toHaveLength(task.history.length);
    });

    it('is not used for a follow-up without ifGenerationMatch', async () => {
      const taskStore = new InMemoryTaskStore();
      const handler = new DefaultRequestHandler(agentCard, taskStore, inputRequiredAgent);
      const task = await waitingTask(handler);
      const compareAndSet = vi.spyOn(taskStore, 'saveIfGenerationMatches');

      await handler.sendMessage(send('more', task), context);

      expect(compareAndSet).not.toHaveBeenCalled();
    });
  });

  it('works with a store that has no saveIfGenerationMatches', async () => {
    const inner = new InMemoryTaskStore();
    const plainStore = {
      save: inner.save.bind(inner),
      load: inner.load.bind(inner),
      list: inner.list.bind(inner),
    };
    const handler = new DefaultRequestHandler(agentCard, plainStore, inputRequiredAgent);
    const task = await waitingTask(handler);

    await expect(
      handler.sendMessage(send('stale', task, task.generation! + 5), context)
    ).rejects.toBeInstanceOf(TaskGenerationMismatchError);
    const result = (await handler.sendMessage(
      send('more', task, task.generation),
      context
    )) as Task;
    expect(result.generation).toBe(task.generation! + 2);
  });
});
