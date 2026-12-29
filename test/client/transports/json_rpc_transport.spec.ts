import {
  JsonRpcTransport,
  JsonRpcTransportFactory,
} from '../../../src/client/transports/json_rpc_transport.js';
import { describe, it, beforeEach, expect, vi, type Mock } from 'vitest';
import { Role } from '../../../src/index.js';
import {
  type AgentCard,
  GetTaskPushNotificationConfigRequest,
  ListTaskPushNotificationConfigsRequest,
  SendMessageRequest,
  TaskPushNotificationConfig,
} from '../../../src/types/pb/a2a.js';
import { RequestOptions } from '../../../src/client/multitransport-client.js';
import { HTTP_EXTENSION_HEADER } from '../../../src/constants.js';
import { ServiceParameters, withA2AExtensions } from '../../../src/client/service-parameters.js';
import { LegacyJsonRpcTransport } from '../../../src/compat/v0_3/client/transports/json_rpc_transport.js';
import {
  A2A_ERROR_CODE,
  JsonRpcTaskNotFoundError,
  JsonRpcTransportError,
  TaskNotFoundError,
} from '../../../src/errors/index.js';

describe('JsonRpcTransport', () => {
  let transport: JsonRpcTransport;
  let mockFetch: Mock<typeof fetch>;
  const endpoint = 'https://test.endpoint/api';

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new JsonRpcTransport({
      endpoint,
      fetchImpl: mockFetch,
    });
  });

  describe('protocolName', () => {
    it('should return correct protocol name', () => {
      expect(transport.protocolName).toBe('JSONRPC');
    });
  });

  describe('endpoint', () => {
    it('should expose the endpoint', () => {
      expect(transport.endpoint).toBe(endpoint);
    });
  });

  describe('sendMessage', () => {
    it('should correctly add the extension headers', async () => {
      const messageParams: SendMessageRequest = {
        tenant: '',
        message: {
          messageId: 'test-msg-1',
          role: Role.ROLE_USER,
          parts: [
            {
              content: {
                $case: 'text',
                value: 'Hello, agent!',
              },
              filename: '',
              mediaType: '',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: undefined,
          referenceTaskIds: [],
        },
        configuration: undefined,
        metadata: {},
      };

      const expectedExtensions = 'extension1,extension2';
      const serviceParameters = ServiceParameters.create(withA2AExtensions(expectedExtensions));
      const options: RequestOptions = {
        serviceParameters,
      };

      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: {
              message: {
                messageId: 'response-msg-1',
                role: Role.ROLE_AGENT,
                content: [{ part: { $case: 'text', value: 'Response' } }],
              },
            },
            id: 1,
          }),
          {
            status: 200,
          }
        )
      );
      await transport.sendMessage(messageParams, options);
      const fetchArgs = mockFetch.mock.calls[0][1];
      const headers = fetchArgs.headers;
      expect((headers as any)[HTTP_EXTENSION_HEADER]).to.deep.equal(expectedExtensions);
    });
  });

  describe('JSON-RPC response validation', () => {
    it.each([
      ['missing', undefined, 'undefined'],
      ['invalid', '1.0', '"1.0"'],
      ['numeric', 2.0, '2'],
      ['null', null, 'null'],
    ])(
      'rejects unary responses with a %s jsonrpc version',
      async (_description, jsonrpc, received) => {
        mockFetch.mockResolvedValue(
          new Response(
            JSON.stringify({
              ...(jsonrpc === undefined ? {} : { jsonrpc }),
              result: { ok: true },
              id: 1,
            }),
            { status: 200 }
          )
        );

        await expect(transport.callExtensionMethod('test/method', {})).rejects.toThrow(
          `Invalid JSON-RPC response for test/method: expected 'jsonrpc' to be exactly '2.0', got ${received}.`
        );
      }
    );

    it.each([
      ['missing', undefined, 'undefined'],
      ['invalid', '1.0', '"1.0"'],
      ['numeric', 2.0, '2'],
      ['null', null, 'null'],
    ])('rejects SSE events with a %s jsonrpc version', async (_description, jsonrpc, received) => {
      const event: Record<string, unknown> = {
        ...(jsonrpc === undefined ? {} : { jsonrpc }),
        result: {
          message: {
            messageId: 'response-msg-1',
            role: 'ROLE_AGENT',
            parts: [],
          },
        },
        id: 1,
      };
      mockFetch.mockResolvedValue(
        new Response(`data: ${JSON.stringify(event)}\n\n`, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      );

      const request: SendMessageRequest = {
        tenant: '',
        message: {
          messageId: 'test-msg-1',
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
      const stream = transport.sendMessageStream(request);

      await expect(stream.next()).rejects.toThrow(
        `Invalid JSON-RPC response for SSE event: expected 'jsonrpc' to be exactly '2.0', got ${received}.`
      );
    });
  });

  describe('SSE Content-Type validation', () => {
    const streamRequest: SendMessageRequest = {
      tenant: '',
      message: {
        messageId: 'ct-msg-1',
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
        jsonrpc: '2.0',
        result: {
          message: {
            messageId: 'ct-reply-1',
            role: 'ROLE_AGENT',
            parts: [],
          },
        },
        id: 1,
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

    it('rejects prefix-colliding Content-Type', async () => {
      mockFetch.mockResolvedValue(
        new Response('not an event stream', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream-custom' },
        })
      );

      const stream = transport.sendMessageStream(streamRequest);
      await expect(stream.next()).rejects.toThrow(
        "Invalid response Content-Type for SSE stream for SendStreamingMessage. Expected 'text/event-stream'."
      );
    });
  });

  describe('SSE error events', () => {
    const request: SendMessageRequest = {
      tenant: '',
      message: {
        messageId: 'test-msg-1',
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

    const mockErrorResponse = (
      error: { code: number; message: string; data?: unknown },
      stream: boolean
    ) => {
      mockFetch.mockImplementation(async (_url, init) => {
        const { id } = JSON.parse(init!.body as string);
        const envelope = JSON.stringify({ jsonrpc: '2.0', id, error });
        return stream
          ? new Response(`data: ${envelope}\n\n`, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            })
          : new Response(envelope, { status: 200 });
      });
    };

    it('throws the same typed error as a unary response', async () => {
      const error = { code: A2A_ERROR_CODE.TASK_NOT_FOUND, message: 'Task not found' };

      mockErrorResponse(error, false);
      const unaryError = await transport.sendMessage(request).catch((e: unknown) => e);
      expect(unaryError).toBeInstanceOf(JsonRpcTaskNotFoundError);

      mockErrorResponse(error, true);
      const streamError = await transport
        .sendMessageStream(request)
        .next()
        .catch((e: unknown) => e);
      expect(streamError).toBeInstanceOf(JsonRpcTaskNotFoundError);
      expect(streamError).toBeInstanceOf(TaskNotFoundError);
      expect((streamError as JsonRpcTaskNotFoundError).envelopeCode).toBe(
        A2A_ERROR_CODE.TASK_NOT_FOUND
      );
      expect((streamError as Error).message).toBe((unaryError as Error).message);
    });

    it('throws JsonRpcTransportError for unknown error codes', async () => {
      mockErrorResponse({ code: -42000, message: 'mystery', data: { detail: 'x' } }, true);

      const streamError = await transport
        .sendMessageStream(request)
        .next()
        .catch((e: unknown) => e);
      expect(streamError).toBeInstanceOf(JsonRpcTransportError);
      expect((streamError as JsonRpcTransportError).errorResponse.error).toEqual({
        code: -42000,
        message: 'mystery',
        data: { detail: 'x' },
      });
    });
  });

  describe('TaskPushNotificationConfig', () => {
    it('createTaskPushNotificationConfig should send correct params and return config', async () => {
      const config: TaskPushNotificationConfig = {
        tenant: '',
        id: 'config1',
        taskId: 'task1',
        url: 'https://webhook.site',
        token: 'token123',
        authentication: undefined,
      };

      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: config,
            id: 1,
          }),
          { status: 200 }
        )
      );

      const result = await transport.createTaskPushNotificationConfig(config);

      const fetchArgs = mockFetch.mock.calls[0][1];
      const body = JSON.parse(fetchArgs.body as string);
      expect(body.method).toBe('CreateTaskPushNotificationConfig');
      expect(body.params).toEqual({
        id: 'config1',
        taskId: 'task1',
        url: 'https://webhook.site',
        token: 'token123',
      });
      expect(result).toEqual(config);
    });

    it('getTaskPushNotificationConfig should return config', async () => {
      const params: GetTaskPushNotificationConfigRequest = {
        id: 'config1',
        taskId: 'task1',
        tenant: '',
      };

      const expectedConfig: TaskPushNotificationConfig = {
        tenant: '',
        id: 'config1',
        taskId: 'task1',
        url: 'https://webhook.site',
        token: 'token123',
        authentication: undefined,
      };

      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: expectedConfig,
            id: 1,
          }),
          { status: 200 }
        )
      );

      const result = await transport.getTaskPushNotificationConfig(params);

      const fetchArgs = mockFetch.mock.calls[0][1];
      const body = JSON.parse(fetchArgs.body as string);
      expect(body.method).toBe('GetTaskPushNotificationConfig');
      expect(body.params).toEqual({ id: 'config1', taskId: 'task1' });
      expect(result).toEqual(expectedConfig);
    });

    it('listTaskPushNotificationConfig should return list of configs', async () => {
      const params: ListTaskPushNotificationConfigsRequest = {
        taskId: 'task1',
        tenant: '',
        pageSize: 0,
        pageToken: '',
      };

      const expectedConfig: TaskPushNotificationConfig = {
        tenant: '',
        id: 'config1',
        taskId: 'task1',
        url: 'https://webhook.site',
        token: 'token123',
        authentication: undefined,
      };

      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: {
              configs: [expectedConfig],
            },
            id: 1,
          }),
          { status: 200 }
        )
      );

      const result = await transport.listTaskPushNotificationConfig(params);

      const fetchArgs = mockFetch.mock.calls[0][1];
      const body = JSON.parse(fetchArgs.body as string);
      expect(body.method).toBe('ListTaskPushNotificationConfigs');
      expect(body.params).toEqual({ taskId: 'task1' });
      expect(result.configs).toHaveLength(1);
      expect(result.configs[0]).toEqual(expectedConfig);
    });
  });
});

describe('JsonRpcTransportFactory', () => {
  function baseAgentCard(): AgentCard {
    return {
      name: 'a',
      description: '',
      version: '1.0.0',
      supportedInterfaces: [],
      provider: undefined,
      capabilities: undefined,
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: [],
      defaultOutputModes: [],
      skills: [],
      signatures: [],
    };
  }

  it("protocolName is 'JSONRPC'", () => {
    expect(new JsonRpcTransportFactory().protocolName).toBe('JSONRPC');
  });

  describe('legacyCompat enabled', () => {
    it('produces LegacyJsonRpcTransport when matched interface has protocolVersion 0.3', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://a.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '0.3',
        },
      ];
      const factory = new JsonRpcTransportFactory({ legacyCompat: { enabled: true } });
      const transport = await factory.create('https://a.example/rpc', card);
      expect(transport).toBeInstanceOf(LegacyJsonRpcTransport);
    });

    it('produces JsonRpcTransport when matched interface has protocolVersion 1.0', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://a.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '1.0',
        },
      ];
      const factory = new JsonRpcTransportFactory({ legacyCompat: { enabled: true } });
      const transport = await factory.create('https://a.example/rpc', card);
      expect(transport).toBeInstanceOf(JsonRpcTransport);
      expect(transport).not.toBeInstanceOf(LegacyJsonRpcTransport);
    });

    it('produces LegacyJsonRpcTransport when matched interface has empty protocolVersion (defaults to 0.3)', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://a.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '',
        },
      ];
      const factory = new JsonRpcTransportFactory({ legacyCompat: { enabled: true } });
      const transport = await factory.create('https://a.example/rpc', card);
      expect(transport).toBeInstanceOf(LegacyJsonRpcTransport);
    });

    it('disambiguates by URL when multiple JSON-RPC interfaces are present', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://v1.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '1.0',
        },
        {
          url: 'https://v03.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '0.3',
        },
      ];
      const factory = new JsonRpcTransportFactory({ legacyCompat: { enabled: true } });

      const v03 = await factory.create('https://v03.example/rpc', card);
      expect(v03).toBeInstanceOf(LegacyJsonRpcTransport);

      const v1 = await factory.create('https://v1.example/rpc', card);
      expect(v1).toBeInstanceOf(JsonRpcTransport);
      expect(v1).not.toBeInstanceOf(LegacyJsonRpcTransport);
    });

    it('falls back to v1.0 JsonRpcTransport when no JSON-RPC interface is found', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://a.example/grpc',
          protocolBinding: 'GRPC',
          tenant: '',
          protocolVersion: '0.3',
        },
      ];
      const factory = new JsonRpcTransportFactory({ legacyCompat: { enabled: true } });
      const transport = await factory.create('https://a.example/rpc', card);
      expect(transport).toBeInstanceOf(JsonRpcTransport);
      expect(transport).not.toBeInstanceOf(LegacyJsonRpcTransport);
    });
  });

  describe('legacyCompat disabled (default)', () => {
    it('produces JsonRpcTransport for v0.3 interface when legacyCompat option is omitted', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://a.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '0.3',
        },
      ];
      const factory = new JsonRpcTransportFactory();
      const transport = await factory.create('https://a.example/rpc', card);
      expect(transport).toBeInstanceOf(JsonRpcTransport);
      expect(transport).not.toBeInstanceOf(LegacyJsonRpcTransport);
    });

    it('produces JsonRpcTransport for v0.3 interface when legacyCompat.enabled is false', async () => {
      const card = baseAgentCard();
      card.supportedInterfaces = [
        {
          url: 'https://a.example/rpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '0.3',
        },
      ];
      const factory = new JsonRpcTransportFactory({ legacyCompat: { enabled: false } });
      const transport = await factory.create('https://a.example/rpc', card);
      expect(transport).toBeInstanceOf(JsonRpcTransport);
      expect(transport).not.toBeInstanceOf(LegacyJsonRpcTransport);
    });
  });
});
