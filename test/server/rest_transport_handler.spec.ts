import { describe, it, beforeEach, afterEach, expect, vi, type Mock } from 'vitest';

import {
  RestTransportHandler,
  mapErrorToStatus,
  toHTTPError,
  HTTP_STATUS,
} from '../../src/server/transports/rest/rest_transport_handler.js';
import { A2ARequestHandler } from '../../src/server/request_handler/a2a_request_handler.js';
import {
  RequestMalformedError,
  TaskNotFoundError,
  TaskNotCancelableError,
  PushNotificationNotSupportedError,
  UnsupportedOperationError,
} from '../../src/errors/index.js';
import {
  AgentCard,
  Task,
  Message,
  Role,
  TaskState,
  TaskStatus,
  ListTasksResponse,
} from '../../src/index.js';
import { ServerCallContext } from '../../src/server/context.js';

describe('RestTransportHandler', () => {
  let mockRequestHandler: A2ARequestHandler;
  let transportHandler: RestTransportHandler;
  let mockContext: ServerCallContext;

  const testAgentCard: AgentCard = {
    name: 'Test Agent',
    description: 'An agent for testing purposes',
    version: '1.0.0',
    supportedInterfaces: [
      {
        url: 'http://localhost:8080/a2a/v1',
        protocolBinding: 'HTTP+JSON',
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

  const testMessage: Message = {
    messageId: 'msg-1',
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: 'text', value: 'Hello' },
        mediaType: 'text/plain',
        filename: '',
        metadata: undefined,
      },
    ],
    contextId: 'ctx-1',
    taskId: '',
    extensions: [],
    metadata: {},
    referenceTaskIds: [],
  };

  const testTask: Task = {
    id: 'task-1',
    status: {
      state: TaskState.TASK_STATE_COMPLETED,
      message: undefined,
      timestamp: undefined,
    } as TaskStatus,
    contextId: 'ctx-1',
    history: [],
    artifacts: [],
    metadata: {},
  };

  beforeEach(() => {
    mockRequestHandler = {
      getAgentCard: vi.fn().mockResolvedValue(testAgentCard),
      getAuthenticatedExtendedAgentCard: vi.fn().mockResolvedValue(testAgentCard),
      sendMessage: vi.fn().mockResolvedValue(testTask),
      sendMessageStream: vi.fn(),
      getTask: vi.fn().mockResolvedValue(testTask),
      cancelTask: vi.fn().mockResolvedValue(testTask),
      createTaskPushNotificationConfig: vi.fn(),
      getTaskPushNotificationConfig: vi.fn(),
      listTaskPushNotificationConfigs: vi.fn(),
      deleteTaskPushNotificationConfig: vi.fn(),
      resubscribe: vi.fn(),
      listTasks: vi.fn(),
    };
    transportHandler = new RestTransportHandler(mockRequestHandler);
    mockContext = new ServerCallContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('mapErrorToStatus', () => {
    it.each([
      [new RequestMalformedError(''), HTTP_STATUS.BAD_REQUEST],
      [new TaskNotFoundError(''), HTTP_STATUS.NOT_FOUND],
      [new TaskNotCancelableError(''), HTTP_STATUS.BAD_REQUEST],
      [new PushNotificationNotSupportedError(''), HTTP_STATUS.BAD_REQUEST],
      [new UnsupportedOperationError(''), HTTP_STATUS.BAD_REQUEST],
      [new Error(''), HTTP_STATUS.INTERNAL_SERVER_ERROR],
    ])('should map error %s to HTTP status %s', (error, httpStatus) => {
      expect(mapErrorToStatus(error)).to.equal(httpStatus);
    });
  });

  describe('toHTTPError', () => {
    it('should convert A2AError to google.rpc.Status JSON format', () => {
      const error = new RequestMalformedError('Invalid input');
      const httpError = toHTTPError(error, 400);

      expect(httpError.error.code).to.equal(400);
      expect(httpError.error.status).to.equal('INVALID_ARGUMENT');
      expect(httpError.error.message).to.equal('Invalid input');
      expect(httpError.error.details).to.be.an('array');
      expect(httpError.error.details[0]).to.deep.include({
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'INVALID_PARAMS',
        domain: 'a2a-protocol.org',
      });
    });
  });

  describe('getAgentCard', () => {
    it('should return agent card from request handler', async () => {
      const card = await transportHandler.getAgentCard();

      expect(card).to.deep.equal(testAgentCard);
      expect(mockRequestHandler.getAgentCard as Mock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getAuthenticatedExtendedAgentCard', () => {
    it('should return extended agent card from request handler', async () => {
      const card = await transportHandler.getAuthenticatedExtendedAgentCard(
        { tenant: '' },
        mockContext
      );

      expect(card).to.deep.equal(testAgentCard);
      expect(mockRequestHandler.getAuthenticatedExtendedAgentCard as Mock).toHaveBeenCalledTimes(1);
    });
  });

  describe('sendMessage', () => {
    it.each([
      {
        name: 'camelCase',
        input: {
          message: {
            messageId: 'msg-1',
            role: Role.ROLE_USER,
            content: [{ part: { $case: 'text', value: 'Hello' } }],
            contextId: '',
            taskId: '',
            extensions: [],
            metadata: {},
          },
          metadata: {},
          configuration: undefined,
        },
        expectedMessageId: 'msg-1',
      },
    ])(
      'should normalize $name message and call request handler',
      async ({ input, expectedMessageId }) => {
        const result = await transportHandler.sendMessage(input as any, mockContext);

        expect(result).to.deep.equal(testTask);
        expect(mockRequestHandler.sendMessage as Mock).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.objectContaining({ messageId: expectedMessageId }),
          }),
          mockContext
        );
      }
    );

    it('should throw InvalidParams if message is missing', async () => {
      await expect(transportHandler.sendMessage({} as any, mockContext)).rejects.toThrow(
        'message is required'
      );
    });

    it('should throw InvalidParams if request.messageId is missing', async () => {
      const invalidMessage = {
        message: {
          role: Role.ROLE_USER as const,
          parts: [{ part: { $case: 'text', text: 'Hello' } }],
          kind: 'message' as const,
        },
        metadata: {},
        configuration: undefined as any,
      };

      await expect(
        transportHandler.sendMessage(invalidMessage as any, mockContext)
      ).rejects.toThrow('message.messageId is required');
    });
  });

  describe('sendMessageStream', () => {
    it('should call request handler sendMessageStream if streaming supported', async () => {
      async function* mockStream() {
        yield testMessage;
      }
      (mockRequestHandler.sendMessageStream as Mock).mockResolvedValue(mockStream());

      const stream = await transportHandler.sendMessageStream(
        { message: testMessage, metadata: {}, configuration: undefined, tenant: '' },
        mockContext
      );

      expect(stream).toBeDefined();
      expect(mockRequestHandler.sendMessageStream as Mock).toHaveBeenCalled();
    });
  });

  describe('getTask', () => {
    it('should get task by ID', async () => {
      const result = await transportHandler.getTask('task-1', mockContext);

      expect(result).to.deep.equal(testTask);
      expect(mockRequestHandler.getTask as Mock).toHaveBeenCalledWith(
        { id: 'task-1', tenant: '' },
        mockContext
      );
    });

    it('should include historyLength if provided', async () => {
      await transportHandler.getTask('task-1', mockContext, { historyLength: '10' });

      expect(mockRequestHandler.getTask as Mock).toHaveBeenCalledWith(
        { id: 'task-1', historyLength: 10, tenant: '' },
        mockContext
      );
    });

    it('should include timelineLength if provided (including 0)', async () => {
      await transportHandler.getTask('task-1', mockContext, { timelineLength: '0' });

      expect(mockRequestHandler.getTask as Mock).toHaveBeenCalledWith(
        { id: 'task-1', timelineLength: 0, tenant: '' },
        mockContext
      );
    });

    it('should throw InvalidParams if historyLength is invalid', async () => {
      await expect(
        transportHandler.getTask('task-1', mockContext, { historyLength: 'invalid' })
      ).rejects.toThrow('historyLength must be a valid integer');
    });

    it('should throw InvalidParams if historyLength is negative', async () => {
      await expect(
        transportHandler.getTask('task-1', mockContext, { historyLength: '-5' })
      ).rejects.toThrow('historyLength must be non-negative');
    });

    it('should throw InvalidParams if timelineLength is invalid, empty, fractional, or negative', async () => {
      for (const badValue of ['invalid', '', '1.5', '-1']) {
        await expect(
          transportHandler.getTask('task-1', mockContext, { timelineLength: badValue })
        ).rejects.toThrow('timelineLength must be a non-negative integer');
        await expect(
          transportHandler.listTasks({ timelineLength: badValue }, mockContext)
        ).rejects.toThrow('timelineLength must be a non-negative integer');
      }
    });
  });

  describe('listTasks', () => {
    const mockListResponse: ListTasksResponse = {
      tasks: [],
      nextPageToken: '',
      pageSize: 0,
      totalSize: 0,
    };

    it('should delegate parsed query params to the request handler', async () => {
      (mockRequestHandler.listTasks as Mock).mockResolvedValue(mockListResponse);

      const result = await transportHandler.listTasks(
        {
          pageSize: '10',
          pageToken: 'abc',
          historyLength: '5',
          timelineLength: '0',
          contextId: 'ctx-1',
        },
        mockContext
      );

      expect(result).toEqual(mockListResponse);
      expect(mockRequestHandler.listTasks as Mock).toHaveBeenCalledWith(
        {
          tenant: '',
          contextId: 'ctx-1',
          status: TaskState.TASK_STATE_UNSPECIFIED,
          pageSize: 10,
          pageToken: 'abc',
          historyLength: 5,
          timelineLength: 0,
          statusTimestampAfter: undefined,
          includeArtifacts: false,
        },
        mockContext
      );
    });

    it('should forward an unrecognized status filter as UNRECOGNIZED for the request handler to reject', async () => {
      // Parsing is the transport's job; validation lives in
      // DefaultRequestHandler so every transport behaves identically.
      (mockRequestHandler.listTasks as Mock).mockResolvedValue(mockListResponse);

      await transportHandler.listTasks({ status: 'bogus-status' }, mockContext);

      expect(mockRequestHandler.listTasks as Mock).toHaveBeenCalledWith(
        expect.objectContaining({ status: TaskState.UNRECOGNIZED }),
        mockContext
      );
    });

    it('should forward a whitespace-only status filter as UNRECOGNIZED instead of UNSPECIFIED', async () => {
      (mockRequestHandler.listTasks as Mock).mockResolvedValue(mockListResponse);

      await transportHandler.listTasks({ status: '   ' }, mockContext);

      expect(mockRequestHandler.listTasks as Mock).toHaveBeenCalledWith(
        expect.objectContaining({ status: TaskState.UNRECOGNIZED }),
        mockContext
      );
    });

    it('should reject invalid includeArtifacts query values with RequestMalformedError', async () => {
      await expect(
        transportHandler.listTasks({ includeArtifacts: 'yes' }, mockContext)
      ).rejects.toThrow(RequestMalformedError);
      await expect(
        transportHandler.listTasks({ includeArtifacts: '1' }, mockContext)
      ).rejects.toThrow(RequestMalformedError);
    });

    it('should forward an out-of-range numeric status filter as UNRECOGNIZED for the request handler to reject', async () => {
      (mockRequestHandler.listTasks as Mock).mockResolvedValue(mockListResponse);

      await transportHandler.listTasks({ status: '99' }, mockContext);

      expect(mockRequestHandler.listTasks as Mock).toHaveBeenCalledWith(
        expect.objectContaining({ status: TaskState.UNRECOGNIZED }),
        mockContext
      );
    });

    it('should forward historyLength=0 instead of dropping it', async () => {
      (mockRequestHandler.listTasks as Mock).mockResolvedValue(mockListResponse);

      await transportHandler.listTasks({ historyLength: '0' }, mockContext);

      expect(mockRequestHandler.listTasks as Mock).toHaveBeenCalledWith(
        expect.objectContaining({ historyLength: 0 }),
        mockContext
      );
    });

    it('should reject a non-numeric pageSize', async () => {
      await expect(transportHandler.listTasks({ pageSize: 'abc' }, mockContext)).rejects.toThrow(
        /pageSize must be a valid integer/
      );
    });

    it('should reject pageSize=0', async () => {
      await expect(transportHandler.listTasks({ pageSize: '0' }, mockContext)).rejects.toThrow(
        /pageSize must be between 1 and 100/
      );
    });

    it('should pass a valid status filter through to the request handler', async () => {
      (mockRequestHandler.listTasks as Mock).mockResolvedValue(mockListResponse);

      await transportHandler.listTasks({ status: 'TASK_STATE_COMPLETED' }, mockContext);

      expect(mockRequestHandler.listTasks as Mock).toHaveBeenCalledWith(
        expect.objectContaining({ status: TaskState.TASK_STATE_COMPLETED }),
        mockContext
      );
    });
  });

  describe('cancelTask', () => {
    it('should forward supplied cancellation metadata without changing the tenant', async () => {
      const metadata = { reason: 'user_requested' };
      await transportHandler.cancelTask('task-1', mockContext, 'tenant1', metadata);
      expect(mockRequestHandler.cancelTask).toHaveBeenCalledWith(
        { id: 'task-1', tenant: 'tenant1', metadata },
        mockContext
      );
    });

    it('should cancel task by ID', async () => {
      const cancelledTask = {
        ...testTask,
        status: {
          state: TaskState.TASK_STATE_CANCELED,
          message: undefined,
          timestamp: undefined,
        } as TaskStatus,
      };
      (mockRequestHandler.cancelTask as Mock).mockResolvedValue(cancelledTask);

      const result = await transportHandler.cancelTask('task-1', mockContext);

      expect(result.status?.state).to.equal(TaskState.TASK_STATE_CANCELED);
      expect(mockRequestHandler.cancelTask as Mock).toHaveBeenCalledWith(
        { id: 'task-1', tenant: '', metadata: {} },
        mockContext
      );
    });
  });

  describe('resubscribe', () => {
    it('should call request handler resubscribe if streaming supported', async () => {
      async function* mockStream() {
        yield testTask;
      }
      (mockRequestHandler.resubscribe as Mock).mockResolvedValue(mockStream());

      const stream = await transportHandler.resubscribe('task-1', mockContext);

      expect(stream).toBeDefined();
      expect(mockRequestHandler.resubscribe as Mock).toHaveBeenCalledWith(
        { id: 'task-1', tenant: '' },
        mockContext
      );
    });
  });

  describe('Push Notification Config', () => {
    const mockConfig = {
      taskId: 'task-1',
      id: 'config-1',
      url: 'https://example.com/webhook',
    };

    describe('createTaskPushNotificationConfig', () => {
      it('should throw PushNotificationNotSupported if not supported', async () => {
        (mockRequestHandler.getAgentCard as Mock).mockResolvedValue({
          ...testAgentCard,
          capabilities: { pushNotifications: false },
        });

        await expect(
          transportHandler.createTaskPushNotificationConfig(mockConfig as any, mockContext)
        ).rejects.toThrow('Push Notification is not supported');
      });

      it('should normalize and set config if supported', async () => {
        (mockRequestHandler.createTaskPushNotificationConfig as Mock).mockResolvedValue(mockConfig);

        const result = await transportHandler.createTaskPushNotificationConfig(
          mockConfig as any,
          mockContext
        );

        expect(result).to.deep.equal(mockConfig);
      });

      it('should accept id-less config and delegate to the handler (handler assigns UUID)', async () => {
        // The id is optional across all transports. The handler generates
        // a server-side UUID when omitted, so REST must not pre-reject
        // id-less requests (previously threw `RequestMalformedError('id is
        // required')`, breaking parity with JSON-RPC, gRPC, and the
        // reference a2a-python / a2a-go REST dispatchers).
        const idLessConfig = {
          taskId: 'task-1',
          url: 'https://example.com/webhook',
        };
        const assignedConfig = { ...idLessConfig, id: 'server-assigned-uuid' };
        (mockRequestHandler.createTaskPushNotificationConfig as Mock).mockResolvedValue(
          assignedConfig
        );

        const result = await transportHandler.createTaskPushNotificationConfig(
          idLessConfig as any,
          mockContext
        );

        expect(mockRequestHandler.createTaskPushNotificationConfig).toHaveBeenCalledWith(
          idLessConfig,
          mockContext
        );
        expect(result).to.deep.equal(assignedConfig);
      });
    });

    describe('listTaskPushNotificationConfigs', () => {
      it('should list configs for task', async () => {
        const configs = [mockConfig];
        (mockRequestHandler.listTaskPushNotificationConfigs as Mock).mockResolvedValue(configs);

        const result = await transportHandler.listTaskPushNotificationConfigs(
          'task-1',
          {},
          mockContext
        );

        expect(result).to.deep.equal([mockConfig]);
        expect(mockRequestHandler.listTaskPushNotificationConfigs as Mock).toHaveBeenCalledWith(
          { taskId: 'task-1', pageSize: 0, pageToken: '', tenant: '' },
          mockContext
        );
      });

      it('should forward pageSize and pageToken from the query params', async () => {
        (mockRequestHandler.listTaskPushNotificationConfigs as Mock).mockResolvedValue([]);

        await transportHandler.listTaskPushNotificationConfigs(
          'task-1',
          { pageSize: '7', pageToken: 'cursor-abc' },
          mockContext
        );

        expect(mockRequestHandler.listTaskPushNotificationConfigs as Mock).toHaveBeenCalledWith(
          { taskId: 'task-1', pageSize: 7, pageToken: 'cursor-abc', tenant: '' },
          mockContext
        );
      });

      it.each(['abc', '-5', '1.5', '7x'])(
        'should reject a pageSize of %s that is not a non-negative integer',
        async (pageSize) => {
          await expect(
            transportHandler.listTaskPushNotificationConfigs('task-1', { pageSize }, mockContext)
          ).rejects.toThrow(/pageSize must be a non-negative integer/);
          expect(mockRequestHandler.listTaskPushNotificationConfigs as Mock).not.toHaveBeenCalled();
        }
      );

      it('should treat an empty pageSize as unset', async () => {
        (mockRequestHandler.listTaskPushNotificationConfigs as Mock).mockResolvedValue([]);

        await transportHandler.listTaskPushNotificationConfigs(
          'task-1',
          { pageSize: '' },
          mockContext
        );

        expect(mockRequestHandler.listTaskPushNotificationConfigs as Mock).toHaveBeenCalledWith(
          { taskId: 'task-1', pageSize: 0, pageToken: '', tenant: '' },
          mockContext
        );
      });

      it('should forward tenant from the query params', async () => {
        (mockRequestHandler.listTaskPushNotificationConfigs as Mock).mockResolvedValue([]);

        await transportHandler.listTaskPushNotificationConfigs(
          'task-1',
          { tenant: 'tenant-a' },
          mockContext
        );

        expect(mockRequestHandler.listTaskPushNotificationConfigs as Mock).toHaveBeenCalledWith(
          { taskId: 'task-1', pageSize: 0, pageToken: '', tenant: 'tenant-a' },
          mockContext
        );
      });
    });

    describe('getTaskPushNotificationConfig', () => {
      it('should get specific config', async () => {
        (mockRequestHandler.getTaskPushNotificationConfig as Mock).mockResolvedValue(mockConfig);

        const result = await transportHandler.getTaskPushNotificationConfig(
          'task-1',
          'config-1',
          mockContext
        );

        expect(result).to.deep.equal(mockConfig);
        expect(mockRequestHandler.getTaskPushNotificationConfig as Mock).toHaveBeenCalledWith(
          { taskId: 'task-1', id: 'config-1', tenant: '' },
          mockContext
        );
      });

      it('should return config with correct name format', async () => {
        (mockRequestHandler.getTaskPushNotificationConfig as Mock).mockResolvedValue(mockConfig);

        const result = await transportHandler.getTaskPushNotificationConfig(
          'task-1',
          'config-1',
          mockContext
        );

        expect(result.taskId).to.equal('task-1');
      });
    });

    describe('deleteTaskPushNotificationConfig', () => {
      it('should delete specific config', async () => {
        (mockRequestHandler.deleteTaskPushNotificationConfig as Mock).mockResolvedValue(undefined);

        await transportHandler.deleteTaskPushNotificationConfig('task-1', 'config-1', mockContext);

        expect(mockRequestHandler.deleteTaskPushNotificationConfig as Mock).toHaveBeenCalledWith(
          { taskId: 'task-1', id: 'config-1', tenant: '' },
          mockContext
        );
      });
    });
  });

  describe('File parts normalization', () => {
    it.each([
      {
        name: 'camelCase',
        message: {
          messageId: 'msg-file',
          role: Role.ROLE_USER,
          parts: [
            {
              content: {
                $case: 'url',
                value: 'https://example.com/file.pdf',
              },
              mediaType: 'application/pdf',
              filename: 'file.pdf',
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
        metadata: {},
        configuration: undefined,
      },
    ])(
      'should normalize $name file parts to camelCase',
      async ({ message, metadata, configuration }) => {
        await transportHandler.sendMessage(
          { message, metadata, configuration } as any,
          mockContext
        );

        expect(mockRequestHandler.sendMessage as Mock).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.objectContaining({
              parts: [
                expect.objectContaining({
                  content: {
                    $case: 'url',
                    value: 'https://example.com/file.pdf',
                  },
                  mediaType: 'application/pdf',
                }),
              ],
            }),
          }),
          mockContext
        );
      }
    );
  });
});
