import express, { Express } from 'express';
import * as grpc from '@grpc/grpc-js';
import { describe, it, beforeEach, afterEach, expect } from 'vitest';
import {
  AgentExecutionEvent,
  AgentExecutor,
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  RequestContext,
} from '../src/server/index.js';
import { AgentEvent } from '../src/server/events/execution_event_bus.js';
import {
  AgentCard,
  ListTasksRequest,
  Message,
  Role,
  Task,
  TaskArtifactUpdateEvent,
  TaskPushNotificationConfig,
  TaskState,
  TaskStatusUpdateEvent,
  StreamResponse,
} from '../src/index.js';
import {
  TaskNotFoundError,
  TaskNotCancelableError,
  UnsupportedOperationError,
  ExtensionSupportRequiredError,
} from '../src/errors/index.js';
import { agentCardHandler } from '../src/server/express/agent_card_handler.js';
import { jsonRpcHandler } from '../src/server/express/json_rpc_handler.js';
import { restHandler } from '../src/server/express/rest_handler.js';
import { ClientFactory, ClientFactoryOptions } from '../src/client/factory.js';
import type { Client } from '../src/client/multitransport-client.js';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { UserBuilder } from '../src/server/express/common.js';
import { A2AService, grpcService } from '../src/server/grpc/index.js';
import { GrpcTransportFactory } from '../src/client/transports/grpc/grpc_transport.js';
import { ServiceParameters, withA2AVersion } from '../src/client/service-parameters.js';

class TestAgentExecutor implements AgentExecutor {
  constructor(public events: AgentExecutionEvent[] = []) {}

  async execute(_requestContext: RequestContext, eventBus: ExecutionEventBus): Promise<void> {
    for (const message of this.events) {
      eventBus.publish(message);
    }
  }

  cancelTask: (taskId: string, eventBus: ExecutionEventBus) => Promise<void>;
}

interface TransportConfig {
  name: string;
  preferredTransport: string;
  serverPath?: string;
}

const transportConfigs: TransportConfig[] = [
  {
    name: 'JSON-RPC',
    preferredTransport: 'JSONRPC',
    serverPath: '/a2a/rpc',
  },
  {
    name: 'REST',
    preferredTransport: 'HTTP+JSON',
    serverPath: '/a2a/rest',
  },
  {
    name: 'GRPC',
    preferredTransport: 'GRPC',
  },
];

describe('Client E2E tests', () => {
  const clientFactory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new GrpcTransportFactory()],
    })
  );

  transportConfigs.forEach((transportConfig) => {
    describe(`[${transportConfig.name}]`, () => {
      let app: Express;
      let server: Server;
      let grpcServer: grpc.Server;
      let agentExecutor: TestAgentExecutor;
      let agentCard: AgentCard;

      beforeEach(async () => {
        agentExecutor = new TestAgentExecutor();
        agentCard = {
          name: 'Test Agent',
          description: 'An agent for testing purposes',
          version: '1.0.0',
          supportedInterfaces: [
            {
              url: 'localhost',
              protocolBinding: transportConfig.preferredTransport,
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
          provider: { url: '', organization: '' },
          documentationUrl: '',
          securityRequirements: [],
          securitySchemes: {},
          signatures: [],
        };
        const requestHandler = new DefaultRequestHandler(
          agentCard,
          new InMemoryTaskStore(),
          agentExecutor
        );

        app = express();

        app.use(
          '/.well-known/agent-card.json',
          agentCardHandler({ agentCardProvider: requestHandler })
        );

        app.use(
          '/a2a/rpc',
          jsonRpcHandler({
            requestHandler: requestHandler,
            userBuilder: UserBuilder.noAuthentication,
          })
        );

        app.use(
          '/a2a/rest',
          restHandler({ requestHandler: requestHandler, userBuilder: UserBuilder.noAuthentication })
        );

        server = app.listen();
        const address = server.address() as AddressInfo;
        agentCard.supportedInterfaces![0].url = `http://localhost:${address.port}${transportConfig.serverPath}`;

        grpcServer = new grpc.Server();
        grpcServer.addService(
          A2AService,
          grpcService({
            requestHandler: requestHandler,
            userBuilder: UserBuilder.noAuthentication,
          })
        );
        await new Promise<void>((resolve, reject) => {
          grpcServer.bindAsync(
            `localhost:0`,
            grpc.ServerCredentials.createInsecure(),
            (error, port) => {
              if (error) {
                reject(error);
                return;
              }
              if (transportConfig.name === 'GRPC') {
                agentCard.supportedInterfaces![0].url = `localhost:${port}`;
              }
              resolve();
            }
          );
        });
      });

      afterEach(() => {
        server.close();
        grpcServer.forceShutdown();
      });

      describe('sendMessage', () => {
        it('should send a message to the agent', async () => {
          const expected = createTestMessage('1', 'test');
          agentExecutor.events = [AgentEvent.message(expected)];
          const client = await clientFactory.createFromAgentCard(agentCard);

          const actual = await client.sendMessage({
            tenant: '',
            message: createTestMessage('1', 'test'),
            configuration: undefined,
            metadata: {},
          });
          expect(removeUndefinedFields(actual)).to.deep.equal(removeUndefinedFields(expected));
        });
      });

      describe('listTasks', () => {
        const storedTask: Task = {
          id: 'list-1',
          contextId: 'list-ctx',
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            timestamp: undefined,
            message: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        };

        const listParams: ListTasksRequest = {
          tenant: '',
          contextId: '',
          status: TaskState.TASK_STATE_UNSPECIFIED,
          pageSize: 10,
          pageToken: '',
          historyLength: undefined,
          statusTimestampAfter: undefined,
          includeArtifacts: false,
        };

        beforeEach(async () => {
          agentExecutor.events = [AgentEvent.task(storedTask)];
          const seedClient = await clientFactory.createFromAgentCard(agentCard);
          await seedClient.sendMessage({
            tenant: '',
            message: createTestMessage('seed', 'seed'),
            configuration: undefined,
            metadata: {},
          });
        });

        it('should list tasks when no status filter is supplied', async () => {
          const client = await clientFactory.createFromAgentCard(agentCard);

          const result = await client.listTasks(listParams);

          expect(result.tasks).to.have.lengthOf(1);
          expect(result.tasks[0].id).to.equal(storedTask.id);
          expect(result.totalSize).to.equal(1);
        });

        it('should still honour an explicit status filter', async () => {
          const client = await clientFactory.createFromAgentCard(agentCard);

          const matching = await client.listTasks({
            ...listParams,
            status: TaskState.TASK_STATE_COMPLETED,
          });
          expect(matching.tasks).to.have.lengthOf(1);

          const nonMatching = await client.listTasks({
            ...listParams,
            status: TaskState.TASK_STATE_WORKING,
          });
          expect(nonMatching.tasks).to.have.lengthOf(0);
        });
      });

      describe('sendMessageStream', () => {
        it('should send a message to the agent and read event stream', async () => {
          const taskId = '1';
          const contextId = '2';
          const expected: StreamResponse[] = [
            {
              payload: {
                $case: 'task',
                value: {
                  id: taskId,
                  contextId,
                  status: {
                    state: TaskState.TASK_STATE_SUBMITTED,
                    timestamp: undefined,
                    message: undefined,
                  },
                  artifacts: [],
                  history: [createTestMessage('1', 'test')],
                  metadata: {},
                },
              },
            },
            {
              payload: {
                $case: 'statusUpdate',
                value: {
                  taskId,
                  contextId,
                  status: {
                    state: TaskState.TASK_STATE_WORKING,
                    timestamp: undefined,
                    message: undefined,
                  },
                  metadata: {},
                },
              },
            },
            {
              payload: {
                $case: 'artifactUpdate',
                value: {
                  taskId,
                  contextId,
                  artifact: {
                    artifactId: 'art-1',
                    name: 'output',
                    description: '',
                    parts: [
                      {
                        content: { $case: 'text', value: 'hello' },
                        mediaType: 'text/plain',
                        filename: '',
                        metadata: undefined,
                      },
                    ],
                    metadata: {},
                    extensions: [],
                  },
                  append: false,
                  lastChunk: true,
                  metadata: {},
                },
              },
            },
            {
              payload: {
                $case: 'statusUpdate',
                value: {
                  taskId,
                  contextId,
                  status: {
                    state: TaskState.TASK_STATE_COMPLETED,
                    timestamp: undefined,
                    message: undefined,
                  },
                  metadata: {},
                },
              },
            },
          ];
          agentExecutor.events = expected.map((e: any) => {
            const $case = e.payload!.$case;
            const value = e.payload!.value;
            switch ($case) {
              case 'message':
                return AgentEvent.message(value);
              case 'task':
                return AgentEvent.task(value);
              case 'statusUpdate':
                return AgentEvent.statusUpdate(value);
              case 'artifactUpdate':
                return AgentEvent.artifactUpdate(value);
              default:
                throw new Error(`Unknown $case: ${$case}`);
            }
          });
          const client = await clientFactory.createFromAgentCard(agentCard);

          const actual: StreamResponse[] = [];
          for await (const message of client.sendMessageStream({
            tenant: '',
            message: createTestMessage('1', 'test'),
            configuration: undefined,
            metadata: {},
          })) {
            actual.push(message);
          }

          expect(removeUndefinedFields(actual)).to.deep.equal(
            // Each persisted event carries the task's generation after it, and the
            // opening task carries the timeline entries recorded on creation.
            removeUndefinedFields(
              expected.map((event: any, index: number) => {
                const value = { ...event.payload.value, generation: index + 1 };
                if (event.payload.$case === 'task') {
                  value.timeline = [
                    {
                      entry: { $case: 'message', value: createTestMessage('1', 'test') },
                      generation: 1,
                    },
                  ];
                } else if (event.payload.$case === 'artifactUpdate') {
                  value.artifact = {
                    ...event.payload.value.artifact,
                    startGeneration: index + 1,
                    endGeneration: index + 1,
                  };
                }
                return { payload: { ...event.payload, value } };
              })
            )
          );
        });

        it('should fallback to non-streaming sendMessage if agent does not support streaming', async () => {
          agentCard.capabilities.streaming = false;
          const requestMessage = createTestMessage('1', 'request-message');
          const responseMessage = createTestMessage('2', 'response-message');
          agentExecutor.events = [AgentEvent.message(responseMessage)];
          const client = await clientFactory.createFromAgentCard(agentCard);

          const actual: StreamResponse[] = [];
          for await (const message of client.sendMessageStream({
            tenant: '',
            message: requestMessage,
            configuration: undefined,
            metadata: {},
          })) {
            actual.push(message);
          }

          expect(actual).to.have.lengthOf(1);
          expect(removeUndefinedFields(actual[0])).to.deep.equal(
            removeUndefinedFields({
              payload: {
                $case: 'message',
                value: responseMessage,
              },
            })
          );
        });
      });

      describe('resubscribeTask', () => {
        it('streams server-stamped generation on SubscribeToTask across transports', async () => {
          let releasePostSubscribe!: () => void;
          const postSubscribeGate = new Promise<void>((resolve) => {
            releasePostSubscribe = resolve;
          });

          agentExecutor.execute = async (
            requestContext: RequestContext,
            eventBus: ExecutionEventBus
          ) => {
            eventBus.publish(
              AgentEvent.task({
                id: requestContext.taskId,
                contextId: requestContext.contextId,
                status: {
                  state: TaskState.TASK_STATE_WORKING,
                  timestamp: undefined,
                  message: undefined,
                },
                artifacts: [],
                history: [],
                metadata: {},
              })
            );
            await postSubscribeGate;
            eventBus.publish(
              AgentEvent.artifactUpdate({
                taskId: requestContext.taskId,
                contextId: requestContext.contextId,
                artifact: {
                  artifactId: 'e2e-artifact',
                  name: 'Output',
                  description: '',
                  parts: [
                    {
                      content: { $case: 'text', value: 'e2e payload' },
                      mediaType: 'text/plain',
                      filename: '',
                      metadata: undefined,
                    },
                  ],
                  metadata: {},
                  extensions: [],
                },
                append: false,
                lastChunk: true,
                metadata: {},
              })
            );
            eventBus.publish(
              AgentEvent.statusUpdate({
                taskId: requestContext.taskId,
                contextId: requestContext.contextId,
                status: {
                  state: TaskState.TASK_STATE_COMPLETED,
                  timestamp: undefined,
                  message: undefined,
                },
                metadata: {},
              })
            );
          };

          const client = await clientFactory.createFromAgentCard(agentCard);
          const sendStream = client.sendMessageStream({
            tenant: '',
            message: createTestMessage('msg-resub-e2e', 'start'),
            configuration: undefined,
            metadata: {},
          });
          const openingSendFrame = await sendStream.next();
          expect(openingSendFrame.done).to.equal(false);
          const openingSendPayload = (openingSendFrame.value as StreamResponse).payload as {
            $case: 'task';
            value: Task;
          };
          expect(openingSendPayload.$case).to.equal('task');
          const taskId = openingSendPayload.value.id;

          const resubscribeStream = client.resubscribeTask({ id: taskId, tenant: '' });
          const openingResubFrame = await resubscribeStream.next();
          expect(openingResubFrame.done).to.equal(false);
          const openingResubPayload = (openingResubFrame.value as StreamResponse).payload as {
            $case: 'task';
            value: Task;
          };
          expect(openingResubPayload.$case).to.equal('task');
          expect(openingResubPayload.value.id).to.equal(taskId);
          expect(openingResubPayload.value.generation).to.be.greaterThanOrEqual(1);

          releasePostSubscribe();

          const liveFrames: StreamResponse[] = [];
          for await (const streamEvent of resubscribeStream) {
            liveFrames.push(streamEvent);
          }
          for await (const remainingSendEvent of sendStream) {
            void remainingSendEvent;
          }

          expect(liveFrames).to.have.lengthOf(2);
          const artifactPayload = liveFrames[0].payload as {
            $case: 'artifactUpdate';
            value: TaskArtifactUpdateEvent;
          };
          expect(artifactPayload.$case).to.equal('artifactUpdate');
          expect(artifactPayload.value.generation).to.equal(
            openingResubPayload.value.generation! + 1
          );

          const statusPayload = liveFrames[1].payload as {
            $case: 'statusUpdate';
            value: TaskStatusUpdateEvent;
          };
          expect(statusPayload.$case).to.equal('statusUpdate');
          expect(statusPayload.value.status?.state).to.equal(TaskState.TASK_STATE_COMPLETED);
          expect(statusPayload.value.generation).to.equal(
            openingResubPayload.value.generation! + 2
          );
        });
      });

      describe('push notification config', () => {
        const taskId = 'push-task';
        let client: Client;

        const config = (
          id: string,
          url = 'http://localhost:1/webhook'
        ): TaskPushNotificationConfig => ({
          tenant: '',
          id,
          taskId,
          url,
          token: 'push-token',
          authentication: undefined,
        });

        const listConfigs = () =>
          client.listTaskPushNotificationConfig({
            tenant: '',
            taskId,
            pageSize: 10,
            pageToken: '',
          });

        beforeEach(async () => {
          // A config is addressed by the task it belongs to, so the task has to
          // exist before any of this means anything.
          agentExecutor.events = [
            AgentEvent.task({
              id: taskId,
              contextId: 'ctx-push',
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              artifacts: [],
              history: [],
              metadata: {},
            }),
          ];
          client = await clientFactory.createFromAgentCard(agentCard);
          await client.sendMessage({
            tenant: '',
            message: createTestMessage('msg-push', 'test'),
            configuration: {
              returnImmediately: true,
              acceptedOutputModes: [],
              taskPushNotificationConfig: undefined,
            },
            metadata: {},
          });
        });

        it('should create a config against the task named in the request', async () => {
          // Round-trip coverage across all three bindings, not a regression
          // guard for the path-vs-body `taskId` bug: this client sends `taskId`
          // in the path *and* the body, which is why a2a-js could always talk
          // to itself while a conformant caller got 400. That one is pinned in
          // rest_handler.spec.ts, at the layer where a request can be written
          // without the body field.
          const created = await client.createTaskPushNotificationConfig(config('cfg-1'));

          expect(created.taskId).to.equal(taskId);
          expect(created.url).to.equal('http://localhost:1/webhook');
        });

        it('should get a config by id', async () => {
          const created = await client.createTaskPushNotificationConfig(config('cfg-1'));

          const fetched = await client.getTaskPushNotificationConfig({
            tenant: '',
            taskId,
            id: created.id,
          });

          expect(fetched.id).to.equal(created.id);
          expect(fetched.taskId).to.equal(taskId);
          expect(fetched.url).to.equal('http://localhost:1/webhook');
        });

        it('should list the configs registered for the task', async () => {
          await client.createTaskPushNotificationConfig(config('cfg-a'));
          await client.createTaskPushNotificationConfig(
            config('cfg-b', 'http://localhost:2/webhook')
          );

          const listed = await listConfigs();

          expect(listed.configs.map((c) => c.taskId)).to.deep.equal([taskId, taskId]);
          expect(listed.configs.map((c) => c.url)).to.have.members([
            'http://localhost:1/webhook',
            'http://localhost:2/webhook',
          ]);
        });

        it('should delete a config', async () => {
          const created = await client.createTaskPushNotificationConfig(config('cfg-1'));

          await client.deleteTaskPushNotificationConfig({ tenant: '', taskId, id: created.id });

          expect((await listConfigs()).configs).to.be.empty;
        });

        it('should delete only the config named', async () => {
          const doomed = await client.createTaskPushNotificationConfig(config('cfg-a'));
          const survivor = await client.createTaskPushNotificationConfig(
            config('cfg-b', 'http://localhost:2/webhook')
          );

          await client.deleteTaskPushNotificationConfig({ tenant: '', taskId, id: doomed.id });

          expect((await listConfigs()).configs.map((c) => c.id)).to.deep.equal([survivor.id]);
        });
      });

      describe('error round-trip', () => {
        it('should return TaskNotFoundError for non-existent task', async () => {
          const client = await clientFactory.createFromAgentCard(agentCard);

          await expect(client.getTask({ id: 'non-existent-task', tenant: '' })).rejects.toThrow(
            TaskNotFoundError
          );
        });

        it('should return TaskNotFoundError with correct message', async () => {
          const client = await clientFactory.createFromAgentCard(agentCard);

          await expect(client.getTask({ id: 'does-not-exist', tenant: '' })).rejects.toThrow(
            /does-not-exist/
          );
        });

        it('should return TaskNotCancelableError for terminal task', async () => {
          const taskId = 'terminal-task';
          const contextId = 'ctx-terminal';
          agentExecutor.events = [
            AgentEvent.task({
              id: taskId,
              contextId,
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              artifacts: [],
              history: [],
              metadata: {},
            }),
          ];

          const client = await clientFactory.createFromAgentCard(agentCard);

          await client.sendMessage({
            tenant: '',
            message: createTestMessage('msg-terminal', 'test'),
            configuration: {
              returnImmediately: true,
              acceptedOutputModes: [],
              taskPushNotificationConfig: undefined,
            },
            metadata: {},
          });

          await expect(client.cancelTask({ id: taskId, tenant: '', metadata: {} })).rejects.toThrow(
            TaskNotCancelableError
          );
        });

        it('should return UnsupportedOperationError when streaming is disabled', async () => {
          agentCard.capabilities!.streaming = false;

          const client = await clientFactory.createFromAgentCard(agentCard);

          // sendMessageStream falls back to sendMessage when streaming is not supported;
          // resubscribeTask triggers the streaming-specific error path.
          await expect(
            client.resubscribeTask({ id: 'non-existent', tenant: '' }).next()
          ).rejects.toThrow(UnsupportedOperationError);
        });

        it('should return UnsupportedOperationError from sendMessageStream when streaming is disabled', async () => {
          agentCard.capabilities!.streaming = false;

          const client = await clientFactory.createFromAgentCard(agentCard);
          await expect(
            client.transport
              .sendMessageStream(
                {
                  tenant: '',
                  message: createTestMessage('msg-no-streaming', 'test'),
                  configuration: undefined,
                  metadata: {},
                },
                {
                  serviceParameters: ServiceParameters.create(
                    withA2AVersion(client.protocolVersion)
                  ),
                }
              )
              .next()
          ).rejects.toThrow(UnsupportedOperationError);
        });

        it('should return ExtensionSupportRequiredError when required extension is missing', async () => {
          agentCard.capabilities!.extensions = [
            { uri: 'urn:a2a:required-ext', required: true, description: 'Required', params: {} },
          ];

          const client = await clientFactory.createFromAgentCard(agentCard);

          await expect(
            client.sendMessage({
              tenant: '',
              message: createTestMessage('msg-no-ext', 'test'),
              configuration: undefined,
              metadata: {},
            })
          ).rejects.toThrow(ExtensionSupportRequiredError);
        });
      });
    });
  });
});

describe('Multi-tenancy E2E tests', () => {
  // Only REST supports tenant-prefixed URL routing. JSON-RPC uses body params,
  // and gRPC uses request message fields (both tested via the transport handler unit tests).
  describe('[REST] tenant-scoped routing', () => {
    let app: Express;
    let server: Server;
    let agentExecutor: TestAgentExecutor;
    let agentCard: AgentCard;
    let clientFactory: ClientFactory;

    beforeEach(async () => {
      agentExecutor = new TestAgentExecutor();
      agentCard = {
        name: 'Test Agent',
        description: 'A multi-tenant test agent',
        version: '1.0.0',
        supportedInterfaces: [
          {
            url: 'localhost',
            protocolBinding: 'HTTP+JSON',
            tenant: 'test-tenant',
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
        provider: { url: '', organization: '' },
        documentationUrl: '',
        securityRequirements: [],
        securitySchemes: {},
        signatures: [],
      };
      const requestHandler = new DefaultRequestHandler(
        agentCard,
        new InMemoryTaskStore(),
        agentExecutor
      );

      app = express();
      app.use(
        '/a2a/rest',
        restHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication })
      );

      server = app.listen();
      const address = server.address() as AddressInfo;
      agentCard.supportedInterfaces![0].url = `http://localhost:${address.port}/a2a/rest`;
      clientFactory = new ClientFactory();
    });

    afterEach(() => {
      server.close();
    });

    it('should send a message via tenant-prefixed route and retrieve the task', async () => {
      const tenant = 'test-tenant';
      agentExecutor.events = [
        AgentEvent.task({
          id: '1',
          contextId: '2',
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            timestamp: undefined,
            message: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        }),
        AgentEvent.statusUpdate({
          taskId: '1',
          contextId: '2',
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            timestamp: undefined,
            message: undefined,
          },
          metadata: {},
        }),
      ];
      const client = await clientFactory.createFromAgentCard(agentCard);

      const result = await client.sendMessage({
        tenant,
        message: createTestMessage('msg-1', 'Hello from tenant'),
        configuration: undefined,
        metadata: {},
      });

      expect('id' in result).to.equal(true);
      const task = result as Task;
      expect(task.status?.state).to.equal(TaskState.TASK_STATE_COMPLETED);

      const retrieved = await client.getTask({
        id: task.id,
        tenant,
        historyLength: 10,
      });
      expect(retrieved.id).to.equal(task.id);
    });

    it('should isolate tasks between tenants', async () => {
      const requestHandler = new DefaultRequestHandler(
        agentCard,
        new InMemoryTaskStore(),
        agentExecutor
      );

      const isolationApp = express();
      isolationApp.use(
        '/a2a/rest',
        restHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication })
      );
      const isolationServer = isolationApp.listen();
      const address = isolationServer.address() as AddressInfo;

      try {
        const baseUrl = `http://localhost:${address.port}/a2a/rest`;

        agentExecutor.events = [
          AgentEvent.task({
            id: 'task-a',
            contextId: 'ctx-a',
            status: {
              state: TaskState.TASK_STATE_SUBMITTED,
              timestamp: undefined,
              message: undefined,
            },
            artifacts: [],
            history: [],
            metadata: {},
          }),
          AgentEvent.statusUpdate({
            taskId: 'task-a',
            contextId: 'ctx-a',
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              timestamp: undefined,
              message: undefined,
            },
            metadata: {},
          }),
        ];

        const tenantACard = {
          ...agentCard,
          supportedInterfaces: [
            {
              url: baseUrl,
              protocolBinding: 'HTTP+JSON',
              tenant: 'tenant-A',
              protocolVersion: '1.0',
            },
          ],
        };
        const clientA = await clientFactory.createFromAgentCard(tenantACard);
        const resultA = await clientA.sendMessage({
          tenant: 'tenant-A',
          message: createTestMessage('msg-a', 'Hello from A'),
          configuration: undefined,
          metadata: {},
        });
        expect('id' in resultA).to.equal(true);

        // tenant-B should not see tenant-A's task
        const tenantBCard = {
          ...agentCard,
          supportedInterfaces: [
            {
              url: baseUrl,
              protocolBinding: 'HTTP+JSON',
              tenant: 'tenant-B',
              protocolVersion: '1.0',
            },
          ],
        };
        const clientB = await clientFactory.createFromAgentCard(tenantBCard);
        try {
          await clientB.getTask({
            id: (resultA as any).id,
            tenant: 'tenant-B',
            historyLength: 0,
          });
          expect.fail('Expected TaskNotFoundError');
        } catch (error: unknown) {
          expect((error as Error).name).to.equal('TaskNotFoundError');
        }
      } finally {
        isolationServer.close();
      }
    });
  });
});

const removeUndefinedFields = (obj: any) => JSON.parse(JSON.stringify(obj));
function createTestMessage(id: string, text: string): Message {
  return {
    messageId: id,
    extensions: [],
    role: Role.ROLE_USER,
    parts: [
      {
        content: {
          $case: 'text',
          value: text,
        },
        filename: '',
        mediaType: '',
        metadata: undefined,
      },
    ],
    contextId: '',
    taskId: '',
    metadata: undefined,
    referenceTaskIds: [],
  };
}
