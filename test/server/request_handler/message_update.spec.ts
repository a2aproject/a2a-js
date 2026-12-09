import { describe, it, expect, afterEach, vi } from 'vitest';

import { DefaultRequestHandler, InMemoryTaskStore } from '../../../src/server/index.js';
import { AgentEvent, ExecutionEventBus } from '../../../src/server/events/execution_event_bus.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { RequestContext } from '../../../src/server/agent_execution/request_context.js';
import { InMemoryPushNotificationStore } from '../../../src/server/push_notification/push_notification_store.js';
import { PushNotificationSender } from '../../../src/server/push_notification/push_notification_sender.js';
import {
  AgentCard,
  Message,
  Role,
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskState,
} from '../../../src/types/pb/a2a.js';

const V1_1 = new ServerCallContext({ requestedVersion: '1.1' });
const V1_0 = new ServerCallContext({ requestedVersion: '1.0' });

function agentCard(protocolVersion = '1.1'): AgentCard {
  return {
    name: 'Message update agent',
    description: '',
    version: '1.0.0',
    provider: undefined,
    documentationUrl: '',
    supportedInterfaces: [
      { url: 'http://localhost/a2a', protocolBinding: 'JSONRPC', tenant: '', protocolVersion },
    ],
    capabilities: { extensions: [], streaming: true, pushNotifications: true },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
    signatures: [],
  };
}

function userMessage(text: string, taskId = '', contextId = ''): Message {
  return {
    messageId: `msg-${text}`,
    role: Role.ROLE_USER,
    parts: [{ content: { $case: 'text', value: text }, mediaType: '', filename: '', metadata: {} }],
    contextId,
    taskId,
    extensions: [],
    metadata: {},
    referenceTaskIds: [],
  };
}

function request(message: Message): SendMessageRequest {
  return { tenant: '', message, configuration: undefined, metadata: {} };
}

function status(rc: RequestContext, state: TaskState) {
  return AgentEvent.statusUpdate({
    taskId: rc.taskId,
    contextId: rc.contextId,
    status: { state, message: undefined, timestamp: undefined },
    metadata: {},
  });
}

function taskEvent(rc: RequestContext, state: TaskState) {
  return AgentEvent.task({
    id: rc.taskId,
    contextId: rc.contextId,
    status: { state, message: undefined, timestamp: undefined },
    artifacts: [],
    history: [],
    metadata: {},
  });
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

/** `kind:STATE@generation`, or `messageUpdate:text@generation`. */
function describeFrame(frame: StreamResponse): string {
  const payload = frame.payload!;
  switch (payload.$case) {
    case 'task':
    case 'statusUpdate':
      return `${payload.$case}:${TaskState[payload.value.status!.state].replace('TASK_STATE_', '')}@${payload.value.generation}`;
    case 'messageUpdate': {
      const part = payload.value.message?.parts[0]?.content;
      return `messageUpdate:${part?.$case === 'text' ? part.value : '?'}@${payload.value.generation}`;
    }
    default:
      return payload.$case;
  }
}

async function collect(stream: AsyncGenerator<StreamResponse>): Promise<string[]> {
  const frames: string[] = [];
  for await (const frame of stream) {
    frames.push(describeFrame(frame));
  }
  return frames;
}

/**
 * Agent whose first turn publishes SUBMITTED and WORKING and holds the task
 * there; the next turn completes it. Both turns run on the task's one bus.
 */
function holdingAgent() {
  const working = gate();
  const done = gate();
  let turn = 0;
  const executor = {
    async execute(rc: RequestContext, bus: ExecutionEventBus): Promise<void> {
      turn++;
      if (turn > 1) {
        bus.publish(status(rc, TaskState.TASK_STATE_COMPLETED));
        done.open();
        return;
      }
      bus.publish(taskEvent(rc, TaskState.TASK_STATE_SUBMITTED));
      bus.publish(status(rc, TaskState.TASK_STATE_WORKING));
      working.open();
      await done.promise;
    },
    cancelTask: async () => {},
  };
  return { executor, working };
}

/** Agent that asks for input, then works on the answer and completes. */
function multiTurnAgent() {
  let turn = 0;
  return {
    async execute(rc: RequestContext, bus: ExecutionEventBus): Promise<void> {
      turn++;
      if (turn === 1) {
        bus.publish(taskEvent(rc, TaskState.TASK_STATE_SUBMITTED));
        bus.publish(status(rc, TaskState.TASK_STATE_INPUT_REQUIRED));
        return;
      }
      bus.publish(status(rc, TaskState.TASK_STATE_WORKING));
      bus.publish(status(rc, TaskState.TASK_STATE_COMPLETED));
    },
    cancelTask: async () => {},
  };
}

const answer = (task: Task, text = 'more'): SendMessageRequest => ({
  ...request(userMessage(text, task.id, task.contextId)),
  configuration: { returnImmediately: true } as never,
});

describe('TaskMessageUpdateEvent', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('on a streaming send', () => {
    it('is not sent on the stream that sent the message, whose Task already has it', async () => {
      const handler = new DefaultRequestHandler(agentCard(), new InMemoryTaskStore(), {
        ...multiTurnAgent(),
        async execute(rc, bus) {
          if (rc.task) {
            bus.publish(taskEvent(rc, TaskState.TASK_STATE_WORKING));
            bus.publish(status(rc, TaskState.TASK_STATE_COMPLETED));
            return;
          }
          bus.publish(taskEvent(rc, TaskState.TASK_STATE_SUBMITTED));
          bus.publish(status(rc, TaskState.TASK_STATE_INPUT_REQUIRED));
        },
      });
      const task = (await handler.sendMessage(request(userMessage('start')), V1_1)) as Task;

      const frames = await collect(
        handler.sendMessageStream(request(userMessage('more', task.id, task.contextId)), V1_1)
      );

      // 3 is the message itself, which the opening Task already holds.
      expect(frames).toEqual(['task:WORKING@4', 'statusUpdate:COMPLETED@5']);
    });

    it.each([
      { version: '1.1', expected: ['messageUpdate:more@3', 'statusUpdate:COMPLETED@4'] },
      { version: '1.0', expected: ['statusUpdate:COMPLETED@4'] },
    ])(
      'is sent to another stream on the task at $version: $expected',
      async ({ version, expected }) => {
        const { executor, working } = holdingAgent();
        const handler = new DefaultRequestHandler(agentCard(), new InMemoryTaskStore(), executor);
        const stream = handler.sendMessageStream(
          request(userMessage('start')),
          new ServerCallContext({ requestedVersion: version })
        );
        const opening = (await stream.next()).value as StreamResponse;
        const task = opening.payload!.value as Task;
        expect(describeFrame((await stream.next()).value as StreamResponse)).toBe(
          'statusUpdate:WORKING@2'
        );
        await working.promise;

        await handler.sendMessage(answer(task), V1_1);

        expect(await collect(stream)).toEqual(expected);
      }
    );
  });

  describe('on SubscribeToTask', () => {
    async function subscribe(context: ServerCallContext, card = agentCard()) {
      const { executor, working } = holdingAgent();
      const taskStore = new InMemoryTaskStore();
      const handler = new DefaultRequestHandler(card, taskStore, executor);
      const task = (await handler.sendMessage(
        { ...request(userMessage('start')), configuration: { returnImmediately: true } as never },
        V1_1
      )) as Task;
      await working.promise;
      await vi.waitFor(async () =>
        expect((await taskStore.load(task.id, V1_1))?.generation).toBe(2)
      );
      const subscription = handler.resubscribe({ id: task.id, tenant: '' }, context);
      const snapshot = describeFrame((await subscription.next()).value as StreamResponse);
      return { handler, taskStore, task, subscription, snapshot };
    }

    it('reports a message another request adds to the task', async () => {
      const { handler, task, subscription, snapshot } = await subscribe(V1_1);

      await handler.sendMessage(answer(task), V1_1);

      expect([snapshot, ...(await collect(subscription))]).toEqual([
        'task:WORKING@2',
        'messageUpdate:more@3',
        'statusUpdate:COMPLETED@4',
      ]);
    });

    it.each([
      { name: 'a subscriber at 1.0', version: '1.0', card: '1.1' },
      { name: 'a subscriber at 0.3', version: '0.3', card: '1.1' },
      { name: 'an agent card with no 1.1 interface', version: '1.1', card: '1.0' },
    ])('is withheld from $name', async ({ version, card }) => {
      const { handler, task, subscription } = await subscribe(
        new ServerCallContext({ requestedVersion: version }),
        agentCard(card)
      );

      await handler.sendMessage(answer(task), V1_1);

      expect(await collect(subscription)).toEqual(['statusUpdate:COMPLETED@4']);
    });

    it('comes after an event saved just before it and not yet delivered', async () => {
      const { handler, taskStore, task, subscription } = await subscribe(V1_1);
      // The first save after this is COMPLETED from the follow-up turn; hold it.
      const realSave = taskStore.save.bind(taskStore);
      const saveEntered = gate();
      const releaseSave = gate();
      let saves = 0;
      vi.spyOn(taskStore, 'save').mockImplementation(async (saved, context) => {
        saves++;
        if (saves === 2) {
          saveEntered.open();
          await releaseSave.promise;
        }
        await realSave(saved, context);
      });

      const sending = handler.sendMessage(answer(task), V1_1);
      await saveEntered.promise;
      releaseSave.open();
      await sending;

      expect(await collect(subscription)).toEqual([
        'messageUpdate:more@3',
        'statusUpdate:COMPLETED@4',
      ]);
    });
  });

  describe('on push notifications', () => {
    async function pushed(card: AgentCard): Promise<string[]> {
      const sent: StreamResponse[] = [];
      const sender: PushNotificationSender = {
        send: async (response) => {
          sent.push(response);
        },
      };
      const { executor, working } = holdingAgent();
      const handler = new DefaultRequestHandler(
        card,
        new InMemoryTaskStore(),
        executor,
        undefined,
        new InMemoryPushNotificationStore(),
        sender
      );
      const task = (await handler.sendMessage(
        { ...request(userMessage('start')), configuration: { returnImmediately: true } as never },
        V1_1
      )) as Task;
      await working.promise;

      await handler.sendMessage(answer(task), V1_0);

      await vi.waitFor(() => expect(sent.map(describeFrame)).toContain('statusUpdate:COMPLETED@4'));
      // Both turns' requests save the follow-up's COMPLETED (#851), so it is
      // also pushed as COMPLETED@5; only the first four writes matter here.
      return sent.map(describeFrame).filter((frame) => !frame.endsWith('@5'));
    }

    it('is handed to the sender in generation order, whatever the request version', async () => {
      // The sender decides per config; see DefaultPushNotificationSender.
      expect(await pushed(agentCard())).toEqual([
        'task:SUBMITTED@1',
        'statusUpdate:WORKING@2',
        'messageUpdate:more@3',
        'statusUpdate:COMPLETED@4',
      ]);
    });

    it('is not handed to the sender when the agent card lists no 1.1 interface', async () => {
      expect(await pushed(agentCard('1.0'))).toEqual([
        'task:SUBMITTED@1',
        'statusUpdate:WORKING@2',
        'statusUpdate:COMPLETED@4',
      ]);
    });
  });
});
