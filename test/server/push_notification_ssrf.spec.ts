import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express, { Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';

import {
  DefaultRequestHandler,
  InMemoryPushNotificationStore,
  InMemoryTaskStore,
  DefaultPushNotificationSender,
  DefaultExecutionEventBusManager,
  ServerCallContext,
  validateWebhookUrl,
} from '../../src/server/index.js';
import { RequestMalformedError } from '../../src/errors/index.js';
import { AgentCard, Message, Role, Task, TaskState } from '../../src/types/pb/a2a.js';
import { MockAgentExecutor, fakeTaskExecute } from './mocks/agent-executor.mock.js';

describe('Push Notification SSRF Validation (#584)', () => {
  let internalServer: Server;
  let internalPort: number;
  let internalRequests: Array<{ url: string; method: string; headers: Record<string, unknown> }>;

  let taskStore: InMemoryTaskStore;
  let pushNotificationStore: InMemoryPushNotificationStore;
  let pushNotificationSender: DefaultPushNotificationSender;
  let mockExecutor: MockAgentExecutor;
  let handler: DefaultRequestHandler;
  let context: ServerCallContext;

  const agentCard: AgentCard = {
    name: 'SSRF Test Agent',
    description: 'Agent for testing push notification webhook SSRF validation',
    version: '1.0.0',
    supportedInterfaces: [
      {
        url: 'https://agent.example.com/a2a',
        protocolBinding: 'JSONRPC',
        tenant: '',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: true,
      extensions: [],
    },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
    provider: undefined,
    documentationUrl: '',
    securitySchemes: {},
    securityRequirements: [],
    signatures: [],
  };

  const makeMessage = (id = 'msg-1'): Message => ({
    messageId: id,
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: 'text', value: 'hello' },
        mediaType: 'text/plain',
        filename: '',
        metadata: {},
      },
    ],
    contextId: '',
    taskId: '',
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  });

  const makeTask = (id: string): Task => ({
    id,
    contextId: `ctx-${id}`,
    status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
    artifacts: [],
    history: [],
    metadata: {},
  });

  beforeEach(async () => {
    internalRequests = [];
    const app = express();
    app.use(express.json());
    app.all('/internal-admin/keys', (req: Request, res: Response) => {
      internalRequests.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
      });
      res.status(200).json({ ok: true });
    });

    await new Promise<void>((resolve) => {
      internalServer = app.listen(0, '127.0.0.1', () => {
        internalPort = (internalServer.address() as AddressInfo).port;
        resolve();
      });
    });

    taskStore = new InMemoryTaskStore();
    pushNotificationStore = new InMemoryPushNotificationStore();
    pushNotificationSender = new DefaultPushNotificationSender(pushNotificationStore);
    mockExecutor = new MockAgentExecutor();
    mockExecutor.execute = vi.fn().mockImplementation(fakeTaskExecute);
    context = new ServerCallContext();

    handler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      mockExecutor,
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      pushNotificationSender
    );
  });

  afterEach(async () => {
    if (internalServer) {
      await new Promise<void>((resolve) => internalServer.close(() => resolve()));
    }
    vi.restoreAllMocks();
  });

  it('rejects loopback webhook URL in sendMessage before invoking executor or sending POST', async () => {
    await expect(
      handler.sendMessage(
        {
          message: makeMessage('m-loopback'),
          configuration: {
            taskPushNotificationConfig: {
              tenant: '',
              taskId: '',
              id: 'cfg-1',
              url: `http://127.0.0.1:${internalPort}/internal-admin/keys`,
              token: 'attacker-chosen-token',
              authentication: undefined,
            },
            acceptedOutputModes: [],
            historyLength: undefined,
            returnImmediately: false,
          },
          metadata: {},
          tenant: '',
        },
        context
      )
    ).rejects.toThrow(RequestMalformedError);

    expect(mockExecutor.execute).not.toHaveBeenCalled();
    expect(internalRequests).toHaveLength(0);
  });

  it('rejects private/link-local/localhost/non-http URLs in sendMessageStream', async () => {
    await expect(
      (async () => {
        for await (const event of handler.sendMessageStream(
          {
            message: makeMessage('m-stream'),
            configuration: {
              taskPushNotificationConfig: {
                tenant: '',
                taskId: '',
                id: 'cfg-stream',
                url: 'http://169.254.169.254/latest/meta-data/',
                token: '',
                authentication: undefined,
              },
              acceptedOutputModes: [],
              historyLength: undefined,
              returnImmediately: false,
            },
            metadata: {},
            tenant: '',
          },
          context
        )) {
          expect(event).toBeUndefined();
        }
      })()
    ).rejects.toThrow(RequestMalformedError);

    expect(mockExecutor.execute).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1:9999/internal',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/admin',
    'http://192.168.1.1/admin',
    'http://172.16.0.1/admin',
    'http://localhost:9999/x',
    'http://[::1]:9999/x',
    'http://[::ffff:127.0.0.1]:9999/x',
    'file:///etc/passwd',
  ])('rejects disallowed webhook URL %s in createTaskPushNotificationConfig', async (badUrl) => {
    await taskStore.save(makeTask('task-ssrf'), context);

    await expect(
      handler.createTaskPushNotificationConfig(
        {
          tenant: '',
          taskId: 'task-ssrf',
          id: 'cfg-bad',
          url: badUrl,
          token: '',
          authentication: undefined,
        },
        context
      )
    ).rejects.toThrow(RequestMalformedError);

    const stored = await pushNotificationStore.load('task-ssrf', context);
    expect(stored).toHaveLength(0);
  });

  it('blocks DefaultPushNotificationSender from dispatching to a stored loopback URL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await pushNotificationStore.save('task-direct', context, {
      tenant: '',
      taskId: 'task-direct',
      id: 'cfg-direct',
      url: `http://127.0.0.1:${internalPort}/internal-admin/keys`,
      token: 'attacker-token',
      authentication: undefined,
    });

    await pushNotificationSender.send(
      {
        payload: {
          $case: 'task',
          value: makeTask('task-direct'),
        },
      },
      context
    );

    expect(internalRequests).toHaveLength(0);
  });

  it('rejects hostnames that resolve via DNS to private/loopback/link-local IPs', async () => {
    const dnsLookup = vi.fn().mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    await expect(
      validateWebhookUrl('https://rebind.attacker.example/hook', { dnsLookup })
    ).rejects.toThrow(RequestMalformedError);
    expect(dnsLookup).toHaveBeenCalledWith('rebind.attacker.example');
  });

  it('blocks DNS rebinding at dispatch time even if registration passed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    let resolveToPrivate = false;
    const dnsLookup = vi.fn(async () =>
      resolveToPrivate
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }]
    );

    const guardedHandler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      mockExecutor,
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      undefined,
      undefined,
      undefined,
      { webhookValidation: { dnsLookup } }
    );

    await taskStore.save(makeTask('task-rebind'), context);
    await guardedHandler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId: 'task-rebind',
        id: 'cfg-rebind',
        url: 'https://rebind.example.com/hook',
        token: '',
        authentication: undefined,
      },
      context
    );

    // Simulate DNS rebinding before dispatch
    resolveToPrivate = true;
    const senderWithDns = new DefaultPushNotificationSender(pushNotificationStore, {
      webhookValidation: { dnsLookup },
    });
    await senderWithDns.send(
      { payload: { $case: 'task', value: makeTask('task-rebind') } },
      context
    );

    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('passes redirect: error to fetch so 307 redirects to internal IPs are not followed', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
    });
    vi.stubGlobal('fetch', fetchMock);

    await pushNotificationStore.save('task-redir', context, {
      tenant: '',
      taskId: 'task-redir',
      id: 'cfg-redir',
      url: 'https://public.example.com/hook',
      token: '',
      authentication: undefined,
    });

    const senderWithPublicDns = new DefaultPushNotificationSender(pushNotificationStore, {
      webhookValidation: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    });
    await senderWithPublicDns.send(
      { payload: { $case: 'task', value: makeTask('task-redir') } },
      context
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    vi.unstubAllGlobals();
  });

  it('supports allowedHosts (exact hostname, wildcard, and CIDR) and allowHttp: false', async () => {
    await expect(
      validateWebhookUrl('http://localhost:8080/hook', { allowedHosts: ['localhost'] })
    ).resolves.toMatchObject({ url: expect.any(URL) });

    await expect(
      validateWebhookUrl('https://hook.internal.example.com/cb', {
        allowedHosts: ['*.internal.example.com'],
        dnsLookup: async () => [{ address: '10.0.0.5', family: 4 }],
      })
    ).resolves.toMatchObject({ url: expect.any(URL) });

    await expect(
      validateWebhookUrl('http://10.1.2.3/hook', { allowedHosts: ['10.0.0.0/8'] })
    ).resolves.toMatchObject({ url: expect.any(URL) });

    await expect(
      validateWebhookUrl('http://public.example.com/hook', { allowHttp: false })
    ).rejects.toThrow(RequestMalformedError);

    await expect(
      validateWebhookUrl('file:///etc/passwd', { allowPrivateNetworks: true })
    ).rejects.toThrow(RequestMalformedError);
  });

  it('supports injectable custom validateWebhookUrl policy', async () => {
    const customValidator = vi.fn((url: string) => {
      if (!url.startsWith('https://trusted.example.com/')) {
        throw new RequestMalformedError('Only trusted.example.com is allowed');
      }
    });

    const customHandler = new DefaultRequestHandler(
      agentCard,
      taskStore,
      mockExecutor,
      new DefaultExecutionEventBusManager(),
      pushNotificationStore,
      undefined,
      undefined,
      undefined,
      { validateWebhookUrl: customValidator }
    );

    await taskStore.save(makeTask('task-custom'), context);
    await expect(
      customHandler.createTaskPushNotificationConfig(
        {
          tenant: '',
          taskId: 'task-custom',
          id: 'cfg-custom',
          url: 'https://other.example.com/hook',
          token: '',
          authentication: undefined,
        },
        context
      )
    ).rejects.toThrow('Only trusted.example.com is allowed');
    expect(customValidator).toHaveBeenCalledWith('https://other.example.com/hook');
  });
});
