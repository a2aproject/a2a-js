import { Role, type SendMessageRequest } from '../../../src/index.js';
import {
  RestTransport,
  RestTransportFactory,
} from '../../../src/client/transports/rest_transport.js';
import { describe, it, beforeEach, afterEach, expect, vi, type Mock } from 'vitest';
import { RequestOptions } from '../../../src/client/multitransport-client.js';
import { LegacyRestTransport } from '../../../src/compat/v0_3/client/transports/rest_transport.js';
import { HTTP_EXTENSION_HEADER } from '../../../src/constants.js';
import { ServiceParameters, withA2AExtensions } from '../../../src/client/service-parameters.js';
import {
  TaskNotFoundError,
  TaskNotCancelableError,
  PushNotificationNotSupportedError,
} from '../../../src/errors/index.js';
import {
  createMessageParams,
  createMockAgentCard,
  createMockMessage,
  createMockTask,
  createRestResponse,
  createRestErrorResponse,
  createMockProtoMessage,
  createMockProtoTask,
} from '../util.js';
import {
  AgentCard,
  ListTaskPushNotificationConfigsResponse,
  TaskState,
  TaskPushNotificationConfig,
} from '../../../src/types/index.js';

describe('RestTransport', () => {
  let transport: RestTransport;
  let mockFetch: Mock<typeof fetch>;
  const endpoint = 'https://test.endpoint/api';

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new RestTransport({
      endpoint,
      fetchImpl: mockFetch,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should trim trailing slashes from endpoint', async () => {
      const trailingSlashTransport = new RestTransport({
        endpoint: 'https://example.com/a2a/rest/',
        fetchImpl: mockFetch,
      });
      const mockResponse = createMockProtoMessage();
      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      await trailingSlashTransport.sendMessage(createMessageParams());

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal('https://example.com/a2a/rest/message:send');
    });

    it('should trim multiple trailing slashes from endpoint', async () => {
      const trailingSlashTransport = new RestTransport({
        endpoint: 'https://example.com/a2a/rest///',
        fetchImpl: mockFetch,
      });
      const mockResponse = createMockProtoMessage();
      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      await trailingSlashTransport.sendMessage(createMessageParams());

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal('https://example.com/a2a/rest/message:send');
    });

    it('should expose the endpoint without trailing slashes', () => {
      const trailingSlashTransport = new RestTransport({
        endpoint: 'https://example.com/a2a/rest/',
        fetchImpl: mockFetch,
      });
      expect(trailingSlashTransport.endpoint).to.equal('https://example.com/a2a/rest');
    });
  });

  describe('protocolName', () => {
    it('should return correct protocol name', () => {
      expect(transport.protocolName).toBe('HTTP+JSON');
    });
  });

  describe('sendMessage', () => {
    it('should send message successfully', async () => {
      const messageParams = createMessageParams();
      const mockResponse = createMockProtoMessage();

      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      const result = await transport.sendMessage(messageParams);

      expect(result).to.deep.equal(createMockMessage());
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/message:send`);
      expect(options?.method).to.equal('POST');
      expect((options?.headers as Record<string, string>)['Content-Type']).to.equal(
        'application/json'
      );
      expect((options?.headers as Record<string, string>)['Accept']).to.equal(
        'application/a2a+json, application/json'
      );
    });

    it('should send message with tenant prefix successfully', async () => {
      const messageParams = createMessageParams();
      messageParams.tenant = 'tenant1';
      const mockResponse = createMockProtoMessage();

      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      await transport.sendMessage(messageParams);

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tenant1/message:send`);
    });

    it('should correctly add the extension headers', async () => {
      const messageParams = createMessageParams();
      const expectedExtensions = 'extension1,extension2';
      const serviceParameters = ServiceParameters.create(withA2AExtensions(expectedExtensions));
      const options: RequestOptions = { serviceParameters };

      mockFetch.mockResolvedValue(createRestResponse(createMockProtoMessage()));

      await transport.sendMessage(messageParams, options);

      const fetchArgs = mockFetch.mock.calls[0][1];
      const headers = fetchArgs?.headers as Record<string, string>;
      expect(headers[HTTP_EXTENSION_HEADER]).to.equal(expectedExtensions);
    });

    it('should throw TaskNotFoundError on -32001', async () => {
      const messageParams = createMessageParams();
      mockFetch.mockResolvedValue(createRestErrorResponse(-32001, 'Task not found', 404));

      await expect(transport.sendMessage(messageParams)).rejects.toThrow(TaskNotFoundError);
    });
  });

  describe('getTask', () => {
    it('should get task successfully', async () => {
      const taskId = 'task-123';
      const mockTask = createMockProtoTask(taskId);

      mockFetch.mockResolvedValue(createRestResponse(mockTask));

      const result = await transport.getTask({ id: taskId, tenant: '', historyLength: 0 });

      expect(result).to.deep.equal(createMockTask(taskId));
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tasks/${taskId}?historyLength=0`);
      expect(options?.method).to.equal('GET');
    });

    it('should get task with tenant prefix successfully', async () => {
      const taskId = 'task-123';
      const mockTask = createMockProtoTask(taskId);

      mockFetch.mockResolvedValue(createRestResponse(mockTask));

      await transport.getTask({ id: taskId, tenant: 'tenant1', historyLength: 0 });

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tenant1/tasks/${taskId}?historyLength=0`);
    });

    it('should pass historyLength and timelineLength as query parameters', async () => {
      const taskId = 'task-123';
      const historyLength = 10;
      const mockTask = createMockProtoTask(taskId);

      mockFetch.mockResolvedValue(createRestResponse(mockTask));

      const result = await transport.getTask({
        id: taskId,
        tenant: '',
        historyLength,
        timelineLength: 0,
      });

      expect(result).to.deep.equal(createMockTask(taskId));
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).to.equal(
        `${endpoint}/tasks/${taskId}?historyLength=${historyLength}&timelineLength=0`
      );
      expect(options?.method).to.equal('GET');
    });

    it('should throw TaskNotFoundError when task does not exist', async () => {
      mockFetch.mockResolvedValue(createRestErrorResponse(-32001, 'Task not found', 404));

      await expect(
        transport.getTask({ id: 'nonexistent', tenant: '', historyLength: 0 })
      ).rejects.toThrow(TaskNotFoundError);
    });
  });

  describe('cancelTask', () => {
    it('should preserve cancellation metadata in the request body', async () => {
      const metadata = { reason: 'user_requested', audit: { id: 'cancel-001' } };
      mockFetch.mockResolvedValue(createRestResponse(createMockProtoTask('task-1')));

      await transport.cancelTask({ id: 'task-1', tenant: 'tenant1', metadata });

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).toBe(`${endpoint}/tenant1/tasks/task-1:cancel`);
      expect(JSON.parse(options?.body as string).metadata).toEqual(metadata);
    });

    it('should cancel task successfully', async () => {
      const taskId = 'task-123';
      const mockTask = createMockProtoTask(taskId, TaskState.TASK_STATE_CANCELED);

      mockFetch.mockResolvedValue(createRestResponse(mockTask));

      const result = await transport.cancelTask({ id: taskId, tenant: '', metadata: {} });

      expect(result).to.deep.equal(createMockTask(taskId, TaskState.TASK_STATE_CANCELED));
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tasks/${taskId}:cancel`);
      expect(options?.method).to.equal('POST');
    });

    it('should throw TaskNotCancelableError on -32002', async () => {
      mockFetch.mockResolvedValue(createRestErrorResponse(-32002, 'Task cannot be canceled', 409));

      await expect(
        transport.cancelTask({ id: 'task-123', tenant: '', metadata: {} })
      ).rejects.toThrow(TaskNotCancelableError);
    });
  });

  describe('listTasks', () => {
    it('should list tasks successfully', async () => {
      const mockResponse = { tasks: [] as any[], nextPageToken: '', pageSize: 0, totalSize: 0 };
      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      const result = await transport.listTasks({
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: '',
      });

      expect(result).to.deep.equal(mockResponse);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tasks`);
      expect(options?.method).to.equal('GET');
    });

    it('should list tasks with tenant prefix successfully', async () => {
      const mockResponse = { tasks: [] as any[], nextPageToken: '', pageSize: 0, totalSize: 0 };
      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      await transport.listTasks({
        tenant: 'tenant1',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: '',
      });

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tenant1/tasks`);
    });

    it('should pass timelineLength as query parameter', async () => {
      const mockResponse = { tasks: [] as any[], nextPageToken: '', pageSize: 0, totalSize: 0 };
      mockFetch.mockResolvedValue(createRestResponse(mockResponse));

      await transport.listTasks({
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: '',
        timelineLength: 0,
      });

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/tasks?timelineLength=0`);
    });
  });

  describe('getExtendedAgentCard', () => {
    it('should get extended agent card successfully', async () => {
      const mockCard: AgentCard = {
        name: 'Test Agent',
        description: 'A test agent for testing',
        capabilities: {
          streaming: true,
          pushNotifications: true,
          extensions: [],
        },
        skills: [],
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        supportedInterfaces: [
          {
            url: endpoint,
            protocolBinding: 'HTTP+JSON',
            tenant: '',
            protocolVersion: '1.0.0',
          },
        ],
        version: '1.0.0',
        provider: {
          url: '',
          organization: '',
        },
        securityRequirements: [],
        securitySchemes: {},
        documentationUrl: '',
        signatures: [],
      };

      mockFetch.mockResolvedValue(createRestResponse(AgentCard.toJSON(mockCard)));

      const result = await transport.getExtendedAgentCard({ tenant: '' });

      expect(result).toEqual(expect.objectContaining(mockCard));
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/extendedAgentCard`);
      expect(options?.method).to.equal('GET');
    });

    it('should get extended agent card with tenant prefix', async () => {
      const mockCard: AgentCard = {
        name: 'Test Agent',
        description: 'A test agent for testing',
        capabilities: {
          streaming: true,
          pushNotifications: true,
          extensions: [],
        },
        skills: [],
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        supportedInterfaces: [
          {
            url: endpoint,
            protocolBinding: 'HTTP+JSON',
            tenant: 'my-tenant',
            protocolVersion: '1.0.0',
          },
        ],
        version: '1.0.0',
        provider: {
          url: '',
          organization: '',
        },
        securityRequirements: [],
        securitySchemes: {},
        documentationUrl: '',
        signatures: [],
      };

      mockFetch.mockResolvedValue(createRestResponse(AgentCard.toJSON(mockCard)));

      await transport.getExtendedAgentCard({ tenant: 'my-tenant' });

      const [url] = mockFetch.mock.calls[0];
      expect(url).to.equal(`${endpoint}/my-tenant/extendedAgentCard`);
    });
  });

  describe('Push Notification Config', () => {
    const taskId = 'task-123';
    const configId = 'config-456';
    const mockConfig: TaskPushNotificationConfig = {
      tenant: '',
      id: configId,
      taskId: taskId,
      url: 'https://notify.example.com/webhook',
      authentication: undefined,
      token: 'secret-token',
    };

    describe('createTaskPushNotificationConfig', () => {
      it('should create a push notification config successfully', async () => {
        mockFetch.mockResolvedValue(createRestResponse(mockConfig));

        const result = await transport.createTaskPushNotificationConfig(mockConfig);

        expect(result).to.deep.equal(mockConfig);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        const [url, options] = mockFetch.mock.calls[0];
        expect(url).to.equal(`${endpoint}/tasks/${taskId}/pushNotificationConfigs`);
        expect(options?.method).to.equal('POST');
      });

      it('should throw PushNotificationNotSupportedError on -32003', async () => {
        mockFetch.mockResolvedValue(
          createRestErrorResponse(-32003, 'Push notifications not supported', 400)
        );

        await expect(transport.createTaskPushNotificationConfig(mockConfig)).rejects.toThrow(
          PushNotificationNotSupportedError
        );
      });
    });

    describe('getTaskPushNotificationConfig', () => {
      it('should get push notification config successfully', async () => {
        mockFetch.mockResolvedValue(createRestResponse(mockConfig));

        const result = await transport.getTaskPushNotificationConfig({
          id: configId,
          taskId,
          tenant: '',
        });

        expect(result).to.deep.equal(mockConfig);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        const [url, options] = mockFetch.mock.calls[0];
        expect(url).to.equal(`${endpoint}/tasks/${taskId}/pushNotificationConfigs/${configId}`);
        expect(options?.method).to.equal('GET');
      });
    });

    describe('listTaskPushNotificationConfig', () => {
      it('should list push notification configs successfully', async () => {
        const protoConfigs: TaskPushNotificationConfig[] = [
          mockConfig,
          {
            tenant: '',
            id: 'config-789',
            taskId: taskId,
            url: 'https://test.com',
            authentication: undefined,
            token: 'secret-token',
          },
        ];
        const expectedConfigs: TaskPushNotificationConfig[] = [
          mockConfig,
          {
            tenant: '',
            id: 'config-789',
            taskId: taskId,
            url: 'https://test.com',
            authentication: undefined,
            token: 'secret-token',
          },
        ];
        mockFetch.mockResolvedValue(
          createRestResponse(
            ListTaskPushNotificationConfigsResponse.toJSON({
              configs: protoConfigs,
              nextPageToken: '',
            })
          )
        );

        const result = await transport.listTaskPushNotificationConfig({
          taskId,
          tenant: '',
          pageSize: 0,
          pageToken: '',
        });

        expect(result.configs).to.deep.equal(expectedConfigs);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        const [url, options] = mockFetch.mock.calls[0];
        expect(url).to.equal(`${endpoint}/tasks/${taskId}/pushNotificationConfigs`);
        expect(options?.method).to.equal('GET');
      });

      it('sends pageSize and pageToken as query parameters when specified', async () => {
        mockFetch.mockResolvedValue(
          createRestResponse(
            ListTaskPushNotificationConfigsResponse.toJSON({ configs: [], nextPageToken: '' })
          )
        );

        await transport.listTaskPushNotificationConfig({
          taskId,
          tenant: '',
          pageSize: 7,
          pageToken: 'cursor-abc',
        });

        const [url] = mockFetch.mock.calls[0];
        expect(url).to.equal(
          `${endpoint}/tasks/${taskId}/pushNotificationConfigs?pageSize=7&pageToken=cursor-abc`
        );
      });
    });

    describe('deleteTaskPushNotificationConfig', () => {
      it('should delete push notification config successfully', async () => {
        mockFetch.mockResolvedValue(new Response(null, { status: 204 }));

        await transport.deleteTaskPushNotificationConfig({
          id: configId,
          taskId,
          tenant: '',
        });

        expect(mockFetch).toHaveBeenCalledTimes(1);

        const [url, options] = mockFetch.mock.calls[0];
        expect(url).to.equal(`${endpoint}/tasks/${taskId}/pushNotificationConfigs/${configId}`);
        expect(options?.method).to.equal('DELETE');
      });
    });
  });

  describe('SSE Content-Type validation', () => {
    const streamRequest: SendMessageRequest = {
      tenant: '',
      message: {
        messageId: 'stream-msg-1',
        role: Role.ROLE_USER,
        parts: [],
        contextId: '',
        taskId: '',
        extensions: [],
        metadata: undefined,
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: {},
    };

    it('accepts case-insensitive Content-Type with parameters', async () => {
      const event: Record<string, unknown> = {
        message: {
          messageId: 'reply-1',
          role: 'ROLE_AGENT',
          parts: [],
        },
      };
      mockFetch.mockResolvedValue(
        new Response(`data: ${JSON.stringify(event)}\n\n`, {
          status: 200,
          headers: { 'Content-Type': 'TEXT/EVENT-STREAM; charset=utf-8' },
        })
      );

      const events = [];
      for await (const ev of transport.sendMessageStream(streamRequest)) {
        events.push(ev);
      }

      expect(events).toHaveLength(1);
      expect(events[0].payload?.$case).toBe('message');
    });

    it('rejects prefix-colliding Content-Type and cancels the response body', async () => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {}\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      });
      mockFetch.mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream-custom' },
        })
      );

      const stream = transport.sendMessageStream(streamRequest);
      await expect(stream.next()).rejects.toThrow(
        "Invalid response Content-Type for SSE stream. Expected 'text/event-stream', got 'text/event-stream-custom'."
      );
      expect(cancelled).toBe(true);
    });

    it('surfaces the Content-Type error without waiting if body.cancel() never settles', async () => {
      let cancelCalled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {}\n\n'));
        },
        cancel() {
          cancelCalled = true;
          return new Promise<void>(() => {});
        },
      });
      mockFetch.mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const stream = transport.sendMessageStream(streamRequest);
      await expect(stream.next()).rejects.toThrow(
        "Invalid response Content-Type for SSE stream. Expected 'text/event-stream', got 'application/json'."
      );
      expect(cancelCalled).toBe(true);
    });
  });

  describe('Error Handling', () => {
    it('should handle HTTP errors with non-JSON response', async () => {
      mockFetch.mockResolvedValue(
        new Response('Internal Server Error', {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        })
      );

      await expect(
        transport.getTask({ id: 'task-123', tenant: '', historyLength: 0 })
      ).rejects.toThrow('HTTP error');
    });

    it('should handle network errors', async () => {
      mockFetch.mockRejectedValue(new Error('Network error'));

      await expect(
        transport.getTask({ id: 'task-123', tenant: '', historyLength: 0 })
      ).rejects.toThrow('Network error');
    });
  });
});

describe('RestTransportFactory', () => {
  it('should have correct protocol name', () => {
    const factory = new RestTransportFactory();
    expect(factory.protocolName).to.equal('HTTP+JSON');
  });

  it('should create transport with correct endpoint', async () => {
    const factory = new RestTransportFactory();
    const agentCard = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://example.com/api',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '1.0.0',
        },
      ],
    });
    const transport = await factory.create('https://example.com/api', agentCard);
    expect(transport).to.be.instanceOf(RestTransport);
  });
});

describe('legacyCompat enabled', () => {
  it('produces LegacyRestTransport when matched interface has protocolVersion 0.3', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://a.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '0.3',
        },
      ],
    });
    const factory = new RestTransportFactory({ legacyCompat: { enabled: true } });
    const transport = await factory.create('https://a.example/rest', card);
    expect(transport).toBeInstanceOf(LegacyRestTransport);
  });

  it('produces RestTransport when matched interface has protocolVersion 1.0', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://a.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '1.0',
        },
      ],
    });
    const factory = new RestTransportFactory({ legacyCompat: { enabled: true } });
    const transport = await factory.create('https://a.example/rest', card);
    expect(transport).toBeInstanceOf(RestTransport);
    expect(transport).not.toBeInstanceOf(LegacyRestTransport);
  });

  it('produces LegacyRestTransport when matched interface has empty protocolVersion (defaults to 0.3)', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://a.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '',
        },
      ],
    });
    const factory = new RestTransportFactory({ legacyCompat: { enabled: true } });
    const transport = await factory.create('https://a.example/rest', card);
    expect(transport).toBeInstanceOf(LegacyRestTransport);
  });

  it('disambiguates by URL when multiple HTTP+JSON interfaces are present', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://v1.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '1.0',
        },
        {
          url: 'https://v03.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '0.3',
        },
      ],
    });
    const factory = new RestTransportFactory({ legacyCompat: { enabled: true } });

    const v03 = await factory.create('https://v03.example/rest', card);
    expect(v03).toBeInstanceOf(LegacyRestTransport);

    const v1 = await factory.create('https://v1.example/rest', card);
    expect(v1).toBeInstanceOf(RestTransport);
    expect(v1).not.toBeInstanceOf(LegacyRestTransport);
  });

  it('falls back to v1.0 RestTransport when no HTTP+JSON interface is found', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://a.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '0.3',
        },
      ],
    });
    const factory = new RestTransportFactory({ legacyCompat: { enabled: true } });
    const transport = await factory.create('https://a.example/rest', card);
    expect(transport).toBeInstanceOf(RestTransport);
    expect(transport).not.toBeInstanceOf(LegacyRestTransport);
  });
});

describe('legacyCompat disabled (default)', () => {
  it('produces RestTransport for v0.3 interface when legacyCompat option is omitted', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://a.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '0.3',
        },
      ],
    });
    const factory = new RestTransportFactory();
    const transport = await factory.create('https://a.example/rest', card);
    expect(transport).toBeInstanceOf(RestTransport);
    expect(transport).not.toBeInstanceOf(LegacyRestTransport);
  });

  it('produces RestTransport for v0.3 interface when legacyCompat.enabled is false', async () => {
    const card = createMockAgentCard({
      supportedInterfaces: [
        {
          url: 'https://a.example/rest',
          protocolBinding: 'HTTP+JSON',
          tenant: '',
          protocolVersion: '0.3',
        },
      ],
    });
    const factory = new RestTransportFactory({ legacyCompat: { enabled: false } });
    const transport = await factory.create('https://a.example/rest', card);
    expect(transport).toBeInstanceOf(RestTransport);
    expect(transport).not.toBeInstanceOf(LegacyRestTransport);
  });
});
