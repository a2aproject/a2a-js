import { describe, it, beforeEach, afterEach, expect, vi, type Mock } from 'vitest';
import { credentials, Metadata, ServiceError, status } from '@grpc/grpc-js';
import {
  GrpcTransport,
  GrpcTransportFactory,
} from '../../../src/client/transports/grpc/grpc_transport.js';
import { A2AServiceClient } from '../../../src/grpc/pb/a2a.js';
import {
  TaskNotFoundError,
  TaskNotCancelableError,
  PushNotificationNotSupportedError,
} from '../../../src/errors/index.js';
import { buildGrpcErrorMetadata } from '../../../src/errors/grpc/index.js';
import {
  createMessageParams,
  createMockAgentCard,
  createMockMessage,
  createMockTask,
} from '../util.js';
import { TaskState } from '../../../src/index.js';

vi.mock('../../../src/grpc/pb/a2a.js', () => {
  const A2AServiceClient = vi.fn();
  A2AServiceClient.prototype.getExtendedAgentCard = vi.fn();
  A2AServiceClient.prototype.sendMessage = vi.fn();
  A2AServiceClient.prototype.sendStreamingMessage = vi.fn();
  A2AServiceClient.prototype.createTaskPushNotificationConfig = vi.fn();
  A2AServiceClient.prototype.getTaskPushNotificationConfig = vi.fn();
  A2AServiceClient.prototype.listTaskPushNotificationConfigs = vi.fn();
  A2AServiceClient.prototype.deleteTaskPushNotificationConfig = vi.fn();
  A2AServiceClient.prototype.getTask = vi.fn();
  A2AServiceClient.prototype.cancelTask = vi.fn();
  A2AServiceClient.prototype.subscribeToTask = vi.fn();
  return { A2AServiceClient };
});

describe('GrpcTransport', () => {
  let transport: GrpcTransport;
  let mockGrpcClient: A2AServiceClient;
  const endpoint = 'localhost:50051';

  const mockUnarySuccess = (method: Mock, response: any) => {
    method.mockImplementation((_req: any, _meta: any, _opts: any, callback: any) => {
      callback(null, response);
      return {};
    });
  };

  const mockUnaryError = (method: Mock, code: number, message: string, sdkError?: Error) => {
    method.mockImplementation((_req: any, _meta: any, _opts: any, callback: any) => {
      const metadata = sdkError ? buildGrpcErrorMetadata(Metadata, sdkError) : undefined;
      const error: Partial<ServiceError> = {
        code: code,
        details: message,
        metadata: metadata ?? new Metadata(),
      };
      callback(error, null);
      return {};
    });
  };

  beforeEach(() => {
    mockGrpcClient = new A2AServiceClient(endpoint, credentials.createInsecure());
    transport = new GrpcTransport({ endpoint });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('protocolName', () => {
    it('should return correct protocol name', () => {
      expect(transport.protocolName).toBe('GRPC');
    });
  });

  describe('endpoint', () => {
    it('should expose the endpoint', () => {
      expect(transport.endpoint).toBe(endpoint);
    });
  });

  describe('getExtendedAgentCard', () => {
    it('should get agent card successfully', async () => {
      const mockCard = createMockAgentCard();
      mockUnarySuccess(mockGrpcClient.getExtendedAgentCard as Mock, mockCard);

      const result = await transport.getExtendedAgentCard({ tenant: '' });

      expect(result).toEqual(mockCard);
      expect(mockGrpcClient.getExtendedAgentCard).toHaveBeenCalled();
    });
  });

  describe('sendMessage', () => {
    it('should send message successfully', async () => {
      const params = createMessageParams();
      const mockResult = createMockMessage();
      mockUnarySuccess(mockGrpcClient.sendMessage as Mock, {
        payload: { $case: 'message', value: mockResult },
      });

      const result = await transport.sendMessage(params);

      expect(result).toEqual(mockResult);
      expect(mockGrpcClient.sendMessage).toHaveBeenCalled();
    });

    it('should reject a missing result when the gRPC callback runs after the call returns', async () => {
      const send = mockGrpcClient.sendMessage as Mock;
      send.mockReturnValueOnce({});

      const result = transport.sendMessage(createMessageParams());
      const callback = send.mock.calls[0][3];
      expect(() => callback(null, { payload: undefined })).not.toThrow();
      await expect(result).rejects.toThrow('Invalid SendMessageResponse: missing result');
    });

    it('should pass service parameters as metadata', async () => {
      const params = createMessageParams();
      const options = { serviceParameters: { 'x-test-header': 'test-value' } };
      mockUnarySuccess(mockGrpcClient.sendMessage as Mock, {
        payload: { $case: 'task', value: createMockTask('task-123') },
      });

      await transport.sendMessage(params, options);

      const calledMetadata = (mockGrpcClient.sendMessage as Mock).mock.calls[0][1] as Metadata;
      expect(calledMetadata.get('x-test-header')).toEqual(['test-value']);
    });

    it('should throw TaskNotFoundError when ErrorInfo reason is TASK_NOT_FOUND', async () => {
      const params = createMessageParams();
      mockUnaryError(
        mockGrpcClient.sendMessage as Mock,
        status.NOT_FOUND,
        'Task Missing',
        new TaskNotFoundError('Task Missing')
      );

      await expect(transport.sendMessage(params)).rejects.toThrow(TaskNotFoundError);
    });

    it('should throw generic Error when no ErrorInfo is present', async () => {
      const params = createMessageParams();
      mockUnaryError(mockGrpcClient.sendMessage as Mock, status.UNKNOWN, 'Internal Error');

      await expect(transport.sendMessage(params)).rejects.toThrow('gRPC error for sendMessage');
    });

    it('should cancel request when signal is aborted', async () => {
      const params = createMessageParams();
      const cancelMock = vi.fn();
      (mockGrpcClient.sendMessage as Mock).mockImplementation((_req, _meta, _opts, callback) => {
        return {
          cancel: () => {
            cancelMock();
            callback({ code: status.CANCELLED, details: 'Cancelled' }, null);
          },
        };
      });

      const controller = new AbortController();
      const promise = transport.sendMessage(params, { signal: controller.signal });

      controller.abort();

      expect(cancelMock).toHaveBeenCalled();
      await expect(promise).rejects.toThrow();
    });
  });

  describe('sendMessageStream', () => {
    it('should yield messages from stream', async () => {
      const params = createMessageParams();
      const mockMsg = createMockMessage();
      const mockMsgResponse = { payload: { $case: 'message', value: mockMsg } };

      const mockStream = {
        [Symbol.asyncIterator]: async function* () {
          yield mockMsgResponse;
        },
        cancel: vi.fn(),
      };
      (mockGrpcClient.sendStreamingMessage as Mock).mockReturnValue(mockStream);

      const iterator = transport.sendMessageStream(params);
      const result = await iterator.next();

      expect(result.value).toEqual(mockMsgResponse);
      expect(mockGrpcClient.sendStreamingMessage).toHaveBeenCalled();
    });

    it('should handle stream errors without ErrorInfo as generic Error', async () => {
      const params = createMessageParams();
      const mockStream = {
        [Symbol.asyncIterator]: async function* () {
          throw { code: 13, message: 'Stream failed', metadata: new Metadata() };
          yield {};
        },
        cancel: vi.fn(),
      };
      (mockGrpcClient.sendStreamingMessage as Mock).mockReturnValue(mockStream);

      const iterator = transport.sendMessageStream(params);
      await expect(iterator.next()).rejects.toThrow('gRPC error for sendStreamingMessage');
    });

    it('should cancel stream when signal is aborted', async () => {
      const params = createMessageParams();
      const cancelMock = vi.fn();
      const mockStream = {
        [Symbol.asyncIterator]: async function* () {
          await new Promise((resolve) => setTimeout(resolve, 50));
          yield { payload: { $case: 'msg', value: createMockMessage() } };
        },
        cancel: cancelMock,
      };
      (mockGrpcClient.sendStreamingMessage as Mock).mockReturnValue(mockStream);

      const controller = new AbortController();
      const iterator = transport.sendMessageStream(params, { signal: controller.signal });

      iterator.next();
      controller.abort();

      expect(cancelMock).toHaveBeenCalled();
    });
  });

  describe('getTask', () => {
    it('should get task successfully', async () => {
      const taskId = 'task-123';
      const mockTask = createMockTask(taskId);
      mockUnarySuccess(mockGrpcClient.getTask as Mock, mockTask);

      const result = await transport.getTask({ id: taskId, tenant: '', historyLength: 0 });

      expect(result).toEqual(mockTask);
      expect(mockGrpcClient.getTask).toHaveBeenCalled();
    });

    it('should throw TaskNotFoundError', async () => {
      mockUnaryError(
        mockGrpcClient.getTask as Mock,
        status.NOT_FOUND,
        'Not Found',
        new TaskNotFoundError('Not Found')
      );
      await expect(
        transport.getTask({ id: 'bad-id', tenant: '', historyLength: 0 })
      ).rejects.toThrow(TaskNotFoundError);
    });
  });

  describe('cancelTask', () => {
    it('should cancel task successfully', async () => {
      const taskId = 'task-123';
      const mockTask = createMockTask(taskId, TaskState.TASK_STATE_CANCELED);
      mockUnarySuccess(mockGrpcClient.cancelTask as Mock, mockTask);

      const result = await transport.cancelTask({ id: taskId, tenant: '', metadata: undefined });

      expect(result).toEqual(mockTask);
      expect(mockGrpcClient.cancelTask).toHaveBeenCalled();
    });

    it('should throw TaskNotCancelableError', async () => {
      mockUnaryError(
        mockGrpcClient.cancelTask as Mock,
        status.FAILED_PRECONDITION,
        'Cannot cancel',
        new TaskNotCancelableError('Cannot cancel')
      );
      await expect(
        transport.cancelTask({ id: 'task-123', tenant: '', metadata: undefined })
      ).rejects.toThrow(TaskNotCancelableError);
    });
  });

  describe('Push Notification Config', () => {
    const taskId = 'task-123';
    const configId = 'config-456';
    const mockConfig = {
      name: `tasks/${taskId}/pushNotificationConfigs/${configId}`,
      pushNotificationConfig: {
        id: configId,
        url: 'http://test',
        token: 'test-token',
        authentication: { schemes: [] as string[], credentials: '' },
      },
    };

    describe('createTaskPushNotificationConfig', () => {
      it('should create config successfully', async () => {
        mockUnarySuccess(mockGrpcClient.createTaskPushNotificationConfig as Mock, mockConfig);

        const result = await transport.createTaskPushNotificationConfig({
          tenant: '',
          id: '',
          taskId: taskId,
          url: 'http://test',
          token: 'test-token',
          authentication: undefined,
        });

        expect(result).toEqual(mockConfig);
        expect(mockGrpcClient.createTaskPushNotificationConfig).toHaveBeenCalled();
      });

      it('should throw PushNotificationNotSupportedError', async () => {
        mockUnaryError(
          mockGrpcClient.createTaskPushNotificationConfig as Mock,
          status.FAILED_PRECONDITION,
          'Not supported',
          new PushNotificationNotSupportedError('Not supported')
        );
        await expect(
          transport.createTaskPushNotificationConfig({
            tenant: '',
            id: '',
            taskId: taskId,
            url: 'http://test',
            token: 'test-token',
            authentication: undefined,
          })
        ).rejects.toThrow(PushNotificationNotSupportedError);
      });
    });

    describe('getTaskPushNotificationConfig', () => {
      it('should get config successfully', async () => {
        mockUnarySuccess(mockGrpcClient.getTaskPushNotificationConfig as Mock, mockConfig);

        const result = await transport.getTaskPushNotificationConfig({
          id: configId,
          taskId,
          tenant: '',
        });

        expect(result).toEqual(mockConfig);
      });
    });

    describe('listTaskPushNotificationConfig', () => {
      it('should list configs successfully', async () => {
        const mockList = [mockConfig];
        mockUnarySuccess(mockGrpcClient.listTaskPushNotificationConfigs as Mock, {
          configs: mockList,
        });

        const result = await transport.listTaskPushNotificationConfig({
          taskId,
          tenant: '',
          pageSize: 0,
          pageToken: '',
        });

        expect(result.configs).toEqual(mockList);
      });
    });

    describe('deleteTaskPushNotificationConfig', () => {
      it('should delete config successfully', async () => {
        mockUnarySuccess(mockGrpcClient.deleteTaskPushNotificationConfig as Mock, {});

        await transport.deleteTaskPushNotificationConfig({
          id: configId,
          taskId: taskId,
          tenant: '',
        });

        expect(mockGrpcClient.deleteTaskPushNotificationConfig).toHaveBeenCalled();
      });
    });
  });

  describe('resubscribeTask', () => {
    it('should yield task updates from stream', async () => {
      const params = { id: 'task-123', tenant: '' };
      const mockUpdate = createMockTask('task-123');
      const mockResponse = { payload: { $case: 'task', value: mockUpdate } };

      const mockStream = {
        [Symbol.asyncIterator]: async function* () {
          yield mockResponse;
        },
        cancel: vi.fn(),
      };
      (mockGrpcClient.subscribeToTask as Mock).mockReturnValue(mockStream);

      const iterator = transport.resubscribeTask(params);
      const result = await iterator.next();

      expect(result.value).toEqual(mockResponse);
    });
  });
});

describe('GrpcTransportFactory', () => {
  it('should have correct protocol name', () => {
    const factory = new GrpcTransportFactory();
    expect(factory.protocolName).toBe('GRPC');
  });

  it('should create transport with correct endpoint', async () => {
    const factory = new GrpcTransportFactory();
    const agentCard = createMockAgentCard({
      supportedInterfaces: [
        { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '1.0.0' },
      ],
    });
    const transport = await factory.create('localhost:50051', agentCard);

    expect(transport).toBeInstanceOf(GrpcTransport);
  });

  describe('legacyCompat dispatch', () => {
    it('produces the v1.0 GrpcTransport when legacyCompat is omitted (default)', async () => {
      const factory = new GrpcTransportFactory();
      const agentCard = createMockAgentCard({
        supportedInterfaces: [
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '0.3' },
        ],
      });
      const transport = await factory.create('localhost:50051', agentCard);
      // Flag is off, so even the v0.3 interface produces the v1.0 transport.
      expect(transport).toBeInstanceOf(GrpcTransport);
    });

    it('produces the v1.0 GrpcTransport when legacyCompat is { enabled: false }', async () => {
      const factory = new GrpcTransportFactory({ legacyCompat: { enabled: false } });
      const agentCard = createMockAgentCard({
        supportedInterfaces: [
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '0.3' },
        ],
      });
      const transport = await factory.create('localhost:50051', agentCard);
      expect(transport).toBeInstanceOf(GrpcTransport);
    });

    it('produces the LegacyGrpcTransport when legacyCompat is enabled and the interface is v0.3', async () => {
      const factory = new GrpcTransportFactory({ legacyCompat: { enabled: true } });
      const agentCard = createMockAgentCard({
        supportedInterfaces: [
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '0.3' },
        ],
      });
      const transport = await factory.create('localhost:50051', agentCard);
      expect(transport.protocolName).toBe('GRPC');
      expect(transport.protocolVersion).toBe('0.3');
    });

    it('still produces the v1.0 GrpcTransport for v1.0 interfaces even with legacyCompat enabled', async () => {
      const factory = new GrpcTransportFactory({ legacyCompat: { enabled: true } });
      const agentCard = createMockAgentCard({
        supportedInterfaces: [
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '1.0' },
        ],
      });
      const transport = await factory.create('localhost:50051', agentCard);
      expect(transport).toBeInstanceOf(GrpcTransport);
    });

    it('prefers v1.0 over v0.3 when both interfaces are present on the same URL', async () => {
      const factory = new GrpcTransportFactory({ legacyCompat: { enabled: true } });
      const agentCard = createMockAgentCard({
        supportedInterfaces: [
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '0.3' },
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '1.0' },
        ],
      });
      const transport = await factory.create('localhost:50051', agentCard);
      // pickMatchingInterface prefers protocolVersion === '1.0'.
      expect(transport).toBeInstanceOf(GrpcTransport);
    });

    it('sends the version negotiated with the interface', async () => {
      const factory = new GrpcTransportFactory();
      const agentCard = createMockAgentCard({
        supportedInterfaces: [
          { url: 'localhost:50051', protocolBinding: 'GRPC', tenant: '', protocolVersion: '1.0' },
        ],
      });
      const transport = await factory.create('localhost:50051', agentCard);
      expect(transport.protocolVersion).toBe('1.0');
      expect(new GrpcTransport({ endpoint: 'x', protocolVersion: '1.1' }).protocolVersion).toBe(
        '1.1'
      );
    });
  });
});
