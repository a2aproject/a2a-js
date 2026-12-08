import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
  TaskStore,
} from '../../../src/server/index.js';
import { jsonRpcHandler, UserBuilder } from '../../../src/server/express/index.js';
import { AgentCard, Role, SendMessageRequest, Task, TaskState } from '../../../src/types/pb/a2a.js';
import { A2A_ERROR_CODE, RequestMalformedError } from '../../../src/errors/index.js';
import { DefaultExecutionEventBusManager } from '../../../src/server/events/execution_event_bus_manager.js';
import { ServerCallContext } from '../../../src/server/context.js';
import { MockAgentExecutor } from '../mocks/agent-executor.mock.js';

describe('DefaultRequestHandler client message role validation', () => {
  let handler: DefaultRequestHandler;
  let taskStore: TaskStore;
  let mockExecutor: MockAgentExecutor;
  let eventBusManager: DefaultExecutionEventBusManager;

  const agentCard: AgentCard = {
    name: 'Role Validation Agent',
    description: 'Test agent for message role validation',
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

  const makeRequest = (role: Role, taskId?: string): SendMessageRequest => ({
    tenant: '',
    configuration: undefined,
    metadata: undefined,
    message: {
      messageId: 'msg-1',
      contextId: 'ctx-1',
      taskId: taskId ?? '',
      role,
      parts: [
        {
          content: { $case: 'text', value: 'caller supplied text' },
          metadata: undefined,
          filename: '',
          mediaType: '',
        },
      ],
      extensions: [],
      referenceTaskIds: [],
      metadata: undefined,
    },
  });

  it.each([
    ['ROLE_AGENT', Role.ROLE_AGENT],
    ['ROLE_UNSPECIFIED', Role.ROLE_UNSPECIFIED],
    ['UNRECOGNIZED', Role.UNRECOGNIZED],
  ])('rejects sendMessage with %s before invoking executor', async (_label, role) => {
    await expect(handler.sendMessage(makeRequest(role), serverContext)).rejects.toThrow(
      RequestMalformedError
    );
    expect(mockExecutor.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['ROLE_AGENT', Role.ROLE_AGENT],
    ['ROLE_UNSPECIFIED', Role.ROLE_UNSPECIFIED],
    ['UNRECOGNIZED', Role.UNRECOGNIZED],
  ])('rejects sendMessageStream with %s before invoking executor', async (_label, role) => {
    const stream = handler.sendMessageStream(makeRequest(role), serverContext);
    await expect(stream.next()).rejects.toThrow(RequestMalformedError);
    expect(mockExecutor.execute).not.toHaveBeenCalled();
  });

  it('does not append a ROLE_AGENT follow-up message to existing task history', async () => {
    const existingTask: Task = {
      id: 'task-existing',
      contextId: 'ctx-1',
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
      history: [],
      artifacts: [],
      metadata: undefined,
    };
    await taskStore.save(existingTask, serverContext);

    await expect(
      handler.sendMessage(makeRequest(Role.ROLE_AGENT, 'task-existing'), serverContext)
    ).rejects.toThrow(RequestMalformedError);

    const loaded = await taskStore.load('task-existing', serverContext);
    expect(loaded?.history).toHaveLength(0);
    expect(mockExecutor.execute).not.toHaveBeenCalled();
  });

  it('rejects non-ROLE_USER messages over Express JSON-RPC with INVALID_PARAMS (-32602)', async () => {
    const app = express();
    app.use(
      '/',
      jsonRpcHandler({
        requestHandler: handler,
        userBuilder: UserBuilder.noAuthentication,
      })
    );

    for (const rolePayload of [
      { role: 'ROLE_AGENT' },
      { role: 'ROLE_UNSPECIFIED' },
      { role: 'INVALID_ROLE' },
      {},
    ]) {
      const response = await request(app)
        .post('/')
        .set('A2A-Version', '1.0')
        .send({
          jsonrpc: '2.0',
          id: 71,
          method: 'SendMessage',
          params: {
            message: {
              messageId: 'role-probe',
              ...rolePayload,
              parts: [{ text: 'caller supplied text' }],
            },
          },
        })
        .expect(200);

      expect(response.body.id).toBe(71);
      expect(response.body.error).toBeDefined();
      expect(response.body.error.code).toBe(A2A_ERROR_CODE.INVALID_PARAMS);
    }

    expect(mockExecutor.execute).not.toHaveBeenCalled();
  });

  it('accepts ROLE_USER messages and invokes executor', async () => {
    mockExecutor.execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.message({
          messageId: 'reply-1',
          contextId: ctx.contextId,
          taskId: '',
          role: Role.ROLE_AGENT,
          parts: [
            {
              content: { $case: 'text', value: 'ok' },
              metadata: undefined,
              filename: '',
              mediaType: '',
            },
          ],
          extensions: [],
          referenceTaskIds: [],
          metadata: undefined,
        })
      );
      bus.finished();
    });

    const result = await handler.sendMessage(makeRequest(Role.ROLE_USER), serverContext);
    expect(mockExecutor.execute).toHaveBeenCalledTimes(1);
    expect('messageId' in result && result.role).toBe(Role.ROLE_AGENT);
  });
});
