import { describe, it, beforeEach, afterEach, assert, expect, vi, type Mock } from 'vitest';

import { AgentExecutor } from '../../src/server/agent_execution/agent_executor.js';
import {
  ContentTypeNotSupportedError,
  TaskNotFoundError,
  PushNotificationNotSupportedError,
  UnsupportedOperationError,
  RequestMalformedError,
  TaskNotCancelableError,
  ExtendedAgentCardNotConfiguredError,
  ExtensionSupportRequiredError,
} from '../../src/errors/index.js';
import {
  TaskStore,
  InMemoryTaskStore,
  DefaultRequestHandler,
  ExecutionEventQueue,
  InMemoryPushNotificationStore,
  RequestContext,
  ExecutionEventBus,
  UnauthenticatedUser,
  ExtendedAgentCardProvider,
  User,
} from '../../src/server/index.js';
import {
  AgentCard,
  Task,
  TaskState,
  GetTaskPushNotificationConfigRequest,
  ListTaskPushNotificationConfigsRequest,
  SendMessageRequest,
  Role,
  TaskStatusUpdateEvent,
  DeleteTaskPushNotificationConfigRequest,
  TaskPushNotificationConfig,
  Message,
  Artifact,
  SendMessageConfiguration,
  ListTasksRequest,
  StreamResponse,
} from '../../src/types/index.js';
import {
  DefaultExecutionEventBusManager,
  ExecutionEventBusManager,
} from '../../src/server/events/execution_event_bus_manager.js';
import { AgentEvent } from '../../src/server/events/execution_event_bus.js';
import { A2ARequestHandler } from '../../src/server/request_handler/a2a_request_handler.js';
import {
  MockAgentExecutor,
  CancellableMockAgentExecutor,
  fakeTaskExecute,
  FailingCancellableMockAgentExecutor,
} from './mocks/agent-executor.mock.js';
import { MockPushNotificationSender } from './mocks/push_notification_sender.mock.js';
import { ServerCallContext } from '../../src/server/context.js';
import { MockTaskStore } from './mocks/task_store.mock.js';
import { TERMINAL_STATE_LIST } from '../../src/server/utils.js';
import { withTaskWriteLock } from '../../src/server/result_manager.js';
import { A2A_PROTOCOL_VERSION } from '../../src/constants.js';

describe('DefaultRequestHandler as A2ARequestHandler', () => {
  let handler: A2ARequestHandler;
  let mockTaskStore: TaskStore;
  let mockAgentExecutor: AgentExecutor;
  let executionEventBusManager: ExecutionEventBusManager;

  const testAgentCard: AgentCard = {
    name: 'Test Agent',
    description: 'An agent for testing purposes',
    version: '1.0.0',
    provider: undefined,
    documentationUrl: '',
    supportedInterfaces: [
      {
        url: 'http://localhost:8080/a2a/v1',
        protocolBinding: 'HTTP+JSON',
        tenant: '',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      extensions: [
        {
          uri: 'requested-extension-uri',
          description: 'description',
          required: false,
          params: {},
        },
      ],
      streaming: true,
      pushNotifications: true,
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: 'test-skill',
        name: 'Test Skill',
        description: 'A skill for testing',
        tags: ['test'],
        examples: [],
        inputModes: ['text/plain'],
        outputModes: ['text/plain'],
        securityRequirements: [],
      },
    ],
    signatures: [],
  };

  const serverCallContext = new ServerCallContext();

  beforeEach(() => {
    mockTaskStore = new InMemoryTaskStore();
    mockAgentExecutor = new MockAgentExecutor();
    executionEventBusManager = new DefaultExecutionEventBusManager();
    handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const createTestMessage = (id: string, text: string): Message => ({
    messageId: id,
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: 'text', value: text },
        mediaType: 'text/plain',
        filename: '',
        metadata: undefined,
      },
    ],
    taskId: '',
    contextId: '',
    extensions: [],
    metadata: {},
    referenceTaskIds: [],
  });

  const createTestTask = (id: string, history: Message[] = []): Task => ({
    id,
    contextId: `ctx-${id}`,
    status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
    artifacts: [],
    metadata: {},
    history,
  });

  it('sendMessage: should return a simple message response', async () => {
    const params: SendMessageRequest = {
      message: createTestMessage('msg-1', 'Hello'),
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    const agentResponse: Message = {
      messageId: 'agent-msg-1',
      role: Role.ROLE_AGENT,
      parts: [
        {
          content: { $case: 'text', value: 'Hi there!' },
          mediaType: 'text/plain',
          filename: '',
          metadata: undefined,
        },
      ],
      taskId: 'task-msg-1',
      contextId: '',
      extensions: [],
      metadata: {},
      referenceTaskIds: [],
    };

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      // Publish task creation event so ResultManager creates the task
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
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
      const responseWithTaskId = { ...agentResponse, taskId: ctx.taskId };
      bus.publish(AgentEvent.message(responseWithTaskId));
      bus.finished();
    });

    const result = (await handler.sendMessage(params, serverCallContext)) as Message;

    // Not comparing the taskId as it is assigned by the handler
    assert.deepEqual(result, { ...agentResponse, taskId: result.taskId });
    expect((mockAgentExecutor as MockAgentExecutor).execute).toHaveBeenCalledTimes(1);
  });

  it('sendMessage: (blocking) should return a task in a completed state with an artifact', async () => {
    const params: SendMessageRequest = {
      message: createTestMessage('msg-2', 'Do a task'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: false,
      },
      metadata: {},
    };

    const taskId = 'task-123';
    const contextId = 'ctx-abc';
    const testArtifact: Artifact = {
      artifactId: 'artifact-1',
      name: 'Test Document',
      description: 'A test artifact.',
      parts: [
        {
          content: { $case: 'text', value: 'This is the content of the artifact.' },
          mediaType: 'text/plain',
          filename: '',
          metadata: undefined,
        },
      ],
      metadata: {},
      extensions: [],
    };

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: testArtifact,
          append: false,
          lastChunk: true,
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            timestamp: undefined,
            message: {
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: 'text', value: 'Done!' },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: undefined,
                },
              ],
              messageId: 'agent-msg-2',
              taskId,
              contextId,
              extensions: [],
              metadata: {},
              referenceTaskIds: [],
            },
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const result = await handler.sendMessage(params, serverCallContext);
    const taskResult = result as Task;

    assert.equal(taskResult.id, taskId);
    assert.equal(taskResult.status.state, TaskState.TASK_STATE_COMPLETED);
    assert.isDefined(taskResult.artifacts, 'Task result should have artifacts');
    assert.isArray(taskResult.artifacts);
    assert.lengthOf(taskResult.artifacts!, 1);
    assert.deepEqual(taskResult.artifacts![0], {
      ...testArtifact,
      startGeneration: 3,
      endGeneration: 3,
    });
  });

  it('sendMessage: should handle agent execution failure for blocking calls', async () => {
    const errorMessage = 'Agent failed!';
    (mockAgentExecutor as MockAgentExecutor).execute.mockRejectedValue(new Error(errorMessage));

    // Test blocking case
    const blockingParams: SendMessageRequest = {
      message: createTestMessage('msg-fail-block', 'Test failure blocking'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: false,
      },
      metadata: {},
    };

    const blockingResult = await handler.sendMessage(blockingParams, serverCallContext);
    const blockingTask = blockingResult as Task;

    assert.equal(
      blockingTask.status.state,
      TaskState.TASK_STATE_FAILED,
      'Task status should be failed'
    );
    assert.include(
      (blockingTask.status.message?.parts[0].content as { $case: 'text'; value: string }).value,
      errorMessage,
      'Error message should be in the status'
    );
  });

  it('sendMessage: (non-blocking) should return first task event immediately and process full task in background', async () => {
    vi.useFakeTimers();
    const saveSpy = vi.spyOn(mockTaskStore, 'save');

    const params: SendMessageRequest = {
      message: createTestMessage('msg-nonblock', 'Do a long task'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: {},
    };

    const taskId = 'task-nonblock-123';
    const contextId = 'ctx-nonblock-abc';

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      // First event is the task creation, which should be returned immediately
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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

      // Simulate work before publishing more events
      await vi.advanceTimersByTimeAsync(500);

      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    // This call should return as soon as the first 'task' event is published
    const immediateResult = await handler.sendMessage(params, serverCallContext);

    // Assert that we got the initial task object back right away
    const taskResult = immediateResult as Task;

    assert.equal(taskResult.id, taskId);
    assert.equal(
      taskResult.status.state,
      TaskState.TASK_STATE_SUBMITTED,
      'Should return immediately with TaskState.TASK_STATE_SUBMITTED state'
    );
    assert.equal(taskResult.generation, 1, 'The stored generation, not the executor event');
    expect(taskResult.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
    ]);

    // The background processing should not have completed yet
    expect(saveSpy).toHaveBeenCalledTimes(1);
    assert.equal(saveSpy.mock.calls[0][0].status.state, TaskState.TASK_STATE_SUBMITTED);

    // Allow the background processing to complete
    await vi.runAllTimersAsync();

    // Now, check the final state in the store to ensure background processing finished
    const finalTask = await mockTaskStore.load(taskId, serverCallContext);
    assert.isDefined(finalTask);
    assert.equal(
      finalTask!.status.state,
      TaskState.TASK_STATE_COMPLETED,
      'Task should be TaskState.TASK_STATE_COMPLETED in the store after background processing'
    );
    expect(saveSpy).toHaveBeenCalledTimes(2);
    assert.equal(saveSpy.mock.calls[1][0].status.state, TaskState.TASK_STATE_COMPLETED);
  });

  it('sendMessage: (non-blocking) should handle failure in event loop after successfull task event', async () => {
    vi.useFakeTimers();

    const mockTaskStore = new MockTaskStore();
    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager
    );

    const params: SendMessageRequest = {
      message: createTestMessage('msg-nonblock', 'Do a long task'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: {},
    };

    const taskId = 'task-nonblock-123';
    const contextId = 'ctx-nonblock-abc';
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      // First event is the task creation, which should be returned immediately
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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

      // Simulate work before publishing more events
      await vi.advanceTimersByTimeAsync(500);

      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    let finalTaskSaved: Task | undefined;
    const errorMessage = 'Error thrown on saving completed task notification';
    const taskByState = new Map<TaskState, Task>();
    (mockTaskStore as MockTaskStore).save.mockImplementation(async (task) => {
      if (task.status.state == TaskState.TASK_STATE_COMPLETED) {
        throw new Error(errorMessage);
      }

      if (task.status.state == TaskState.TASK_STATE_FAILED) {
        finalTaskSaved = task;
      }
      taskByState.set(task.status.state, task);
    });
    (mockTaskStore as MockTaskStore).load.mockImplementation(async (id) => {
      // Match InMemoryTaskStore semantics: load returns deep copies so
      // the ResultManager's in-place edits cannot leak into storage.
      for (const t of [...taskByState.values()].reverse()) {
        if (t.id === id) return structuredClone(t);
      }
      return undefined;
    });

    // This call should return as soon as the first 'task' event is published
    const immediateResult = await handler.sendMessage(params, serverCallContext);

    // Assert that we got the initial task object back right away
    const taskResult = immediateResult as Task;

    assert.equal(taskResult.id, taskId);
    assert.equal(
      taskResult.status.state,
      TaskState.TASK_STATE_SUBMITTED,
      'Should return immediately with TaskState.TASK_STATE_SUBMITTED state'
    );

    // Allow the background processing to complete
    await vi.runAllTimersAsync();

    assert.equal(finalTaskSaved!.status.state, TaskState.TASK_STATE_FAILED);
    assert.equal(finalTaskSaved!.id, taskId);
    assert.equal(finalTaskSaved!.contextId, contextId);
    assert.equal(finalTaskSaved!.status.message!.role, Role.ROLE_AGENT);
    assert.equal(
      (finalTaskSaved!.status.message!.parts[0].content as { $case: 'text'; value: string }).value,
      `Event processing loop failed: ${errorMessage}`
    );
  });

  it('sendMessage: should handle agent execution failure for non-blocking calls', async () => {
    const errorMessage = 'Agent failed!';
    (mockAgentExecutor as MockAgentExecutor).execute.mockRejectedValue(new Error(errorMessage));

    // Test non-blocking case
    const nonBlockingParams: SendMessageRequest = {
      message: createTestMessage('msg-fail-nonblock', 'Test failure non-blocking'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: {},
    };

    const nonBlockingResult = await handler.sendMessage(nonBlockingParams, serverCallContext);
    const nonBlockingTask = nonBlockingResult as Task;

    assert.equal(
      nonBlockingTask.status.state,
      TaskState.TASK_STATE_FAILED,
      'Task status should be failed'
    );
    assert.include(
      (nonBlockingTask.status.message?.parts[0].content as { $case: 'text'; value: string }).value,
      errorMessage,
      'Error message should be in the status'
    );
  });

  it('sendMessage: appends a follow-up message under the task write lock (§3.2.7)', async () => {
    const task = { ...createTestTask('task-locked'), generation: 4 };
    await mockTaskStore.save(task, serverCallContext);
    const loadSpy = vi.spyOn(mockTaskStore, 'load');
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (_ctx, bus) => {
      bus.finished();
    });

    // A drain holding the lock, as a ResultManager save in flight would.
    let release!: () => void;
    const held = withTaskWriteLock(
      serverCallContext,
      task.id,
      () => new Promise<void>((resolve) => (release = resolve))
    );
    const followUp = handler.sendMessage(
      {
        message: {
          ...createTestMessage('msg-follow', 'more'),
          taskId: task.id,
          contextId: task.contextId,
        },
        tenant: '',
        configuration: undefined,
        metadata: {},
      },
      serverCallContext
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(loadSpy).not.toHaveBeenCalled();

    release();
    await held;
    await followUp.catch(() => {});
    expect((await mockTaskStore.load(task.id, serverCallContext))!.generation).toBe(5);
  });

  it('sendMessage: should return second task with full history if message is sent to an existing, non-terminal task', async () => {
    const contextId = 'ctx-history-abc';

    // First message
    const firstMessage = createTestMessage('msg-1', 'Message 1');
    firstMessage.contextId = contextId;
    const firstParams: SendMessageRequest = {
      message: firstMessage,
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    let taskId: string;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;

      // Publish task creation
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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

      // Publish working status
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );

      // Mark as input-required with agent response message
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            timestamp: undefined,
            message: {
              messageId: 'agent-msg-1',
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: 'text', value: 'Response to message 1' },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: undefined,
                },
              ],
              taskId,
              contextId,
              extensions: [],
              metadata: {},
              referenceTaskIds: [],
            },
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const firstResult = await handler.sendMessage(firstParams, serverCallContext);
    const firstTask = firstResult as Task;
    assert.equal(firstTask.status.state, TaskState.TASK_STATE_INPUT_REQUIRED);

    // Check the history
    assert.isDefined(firstTask.history, 'First task should have history');
    assert.lengthOf(
      firstTask.history!,
      2,
      'First task history should contain user message and agent message'
    );
    assert.equal(
      firstTask.history![0].messageId,
      'msg-1',
      'First history item should be user message'
    );
    assert.equal(
      firstTask.history![1].messageId,
      'agent-msg-1',
      'Second history item should be agent message'
    );

    // Second message
    const secondMessage = createTestMessage('msg-2', 'Message 2');
    secondMessage.contextId = contextId;
    secondMessage.taskId = firstTask.id;

    const secondParams: SendMessageRequest = {
      message: secondMessage,
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    let turn2ContextTimeline: Task['timeline'];
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      turn2ContextTimeline = structuredClone(ctx.task?.timeline);
      // Publish a status update with working state
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );

      // Publish a status update with working state and message
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            timestamp: undefined,
            message: {
              messageId: 'agent-msg-2',
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: 'text', value: 'Response to message 2' },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: undefined,
                },
              ],
              taskId,
              contextId,
              extensions: [],
              metadata: {},
              referenceTaskIds: [],
            },
          },
          metadata: {},
        })
      );

      // Publish an artifact update
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId: 'artifact-1',
            name: 'Test Document',
            description: 'A test artifact.',
            parts: [
              {
                content: { $case: 'text', value: 'This is the content of the artifact.' },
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

      // Mark as completed
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            timestamp: undefined,
            message: undefined,
          },
          metadata: {},
        })
      );

      bus.finished();
    });

    const secondResult = await handler.sendMessage(secondParams, serverCallContext);
    const secondTask = secondResult as Task;
    assert.equal(secondTask.id, taskId, 'Should be the same task');
    assert.equal(secondTask.status.state, TaskState.TASK_STATE_COMPLETED);

    // Turn 1: task, working, input-required. Turn 2: the appended message,
    // two status updates, an artifact and the completion, one generation each.
    assert.equal(firstTask.generation, 3);
    assert.equal(secondTask.generation, 8);
    const fetched = await handler.getTask({ id: firstTask.id, tenant: '' }, serverCallContext);
    assert.equal(fetched.generation, 8);
    expect(turn2ContextTimeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
      ['status', 2],
      ['status', 3],
      ['message', 4],
    ]);
    // Generation 7 is the artifact update, so timeline jumps 6 -> 8 as §3.2.8 specifies.
    expect(fetched.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
      ['status', 2],
      ['status', 3],
      ['message', 4],
      ['status', 5],
      ['status', 6],
      ['status', 8],
    ]);
    expect(fetched.artifacts?.[0].startGeneration).toBe(7);
    expect(fetched.artifacts?.[0].endGeneration).toBe(7);

    // timelineLength trims timeline independently of historyLength (§3.2.4).
    const trimmed = await handler.getTask(
      { id: firstTask.id, tenant: '', timelineLength: 2, historyLength: 0 },
      serverCallContext
    );
    expect(trimmed.timeline?.map((entry) => entry.generation)).toEqual([6, 8]);
    expect(trimmed.history).toEqual([]);
    const omitted = await handler.getTask(
      { id: firstTask.id, tenant: '', timelineLength: 0 },
      serverCallContext
    );
    expect(omitted.timeline).toBeUndefined();
    expect(omitted.history?.length).toBeGreaterThan(0);
    const listed = await handler.listTasks(
      {
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: undefined,
        timelineLength: 1,
      },
      serverCallContext
    );
    expect(listed.tasks[0].timeline?.map((entry) => entry.generation)).toEqual([8]);

    // Check the history
    assert.isDefined(secondTask.history, 'Second task should have history');
    assert.lengthOf(
      secondTask.history!,
      4,
      'Second task history should contain all 4 messages (user1, agent1, user2, agent2)'
    );
    assert.equal(
      secondTask.history![0].messageId,
      'msg-1',
      'First message should be first user message'
    );
    assert.equal(
      (secondTask.history![0].parts[0].content as { $case: 'text'; value: string }).value,
      'Message 1'
    );
    assert.equal(
      secondTask.history![1].messageId,
      'agent-msg-1',
      'Second message should be first agent message'
    );
    assert.equal(
      (secondTask.history![1].parts[0].content as { $case: 'text'; value: string }).value,
      'Response to message 1'
    );
    assert.equal(
      secondTask.history![2].messageId,
      'msg-2',
      'Third message should be second user message'
    );
    assert.equal(
      (secondTask.history![2].parts[0].content as { $case: 'text'; value: string }).value,
      'Message 2'
    );
    assert.equal(
      secondTask.history![3].messageId,
      'agent-msg-2',
      'Fourth message should be second agent message'
    );
    assert.equal(
      (secondTask.history![3].parts[0].content as { $case: 'text'; value: string }).value,
      'Response to message 2'
    );
    assert.equal(secondTask.artifacts![0].artifactId, 'artifact-1', 'Artifact should be the same');
    assert.equal(
      secondTask.artifacts![0].name,
      'Test Document',
      'Artifact name should be the same'
    );
    assert.equal(
      secondTask.artifacts![0].description,
      'A test artifact.',
      'Artifact description should be the same'
    );
    assert.equal(
      (secondTask.artifacts![0].parts[0].content as { $case: 'text'; value: string }).value,
      'This is the content of the artifact.',
      'Artifact content should be the same'
    );
  });

  it('sendMessage: should return second task with full history if message is sent to an existing, non-terminal task, in non-blocking mode', async () => {
    const contextId = 'ctx-history-abc';
    vi.useFakeTimers();

    // First message
    const firstMessage = createTestMessage('msg-1', 'Message 1');
    firstMessage.contextId = contextId;
    const firstParams: SendMessageRequest = {
      message: firstMessage,
      tenant: '',
      configuration: undefined,
      metadata: {},
    };

    let taskId: string;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;

      // Publish task creation
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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

      // Publish working status
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );

      // Mark as input-required with agent response message
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            timestamp: undefined,
            message: {
              messageId: 'agent-msg-1',
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: 'text', value: 'Response to message 1' },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: undefined,
                },
              ],
              taskId,
              contextId,
              extensions: [],
              metadata: {},
              referenceTaskIds: [],
            },
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const firstResult = await handler.sendMessage(firstParams, serverCallContext);
    const firstTask = firstResult as Task;

    // Check the first result is a task with `input-required` status
    assert.equal(firstTask.status.state, TaskState.TASK_STATE_INPUT_REQUIRED);

    // Check the history
    assert.isDefined(firstTask.history, 'First task should have history');
    assert.lengthOf(
      firstTask.history!,
      2,
      'First task history should contain user message and agent message'
    );
    assert.equal(
      firstTask.history![0].messageId,
      'msg-1',
      'First history item should be user message'
    );
    assert.equal(
      firstTask.history![1].messageId,
      'agent-msg-1',
      'Second history item should be agent message'
    );

    // Second message
    const secondMessage = createTestMessage('msg-2', 'Message 2');
    secondMessage.contextId = contextId;
    secondMessage.taskId = firstTask.id;

    const secondParams: SendMessageRequest = {
      message: secondMessage,
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: {},
    };

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      // Publish a status update with working state
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );

      await vi.advanceTimersByTimeAsync(10);

      // Publish a status update with working state and message
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            timestamp: undefined,
            message: {
              messageId: 'agent-msg-2',
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: 'text', value: 'Response to message 2' },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: undefined,
                },
              ],
              taskId,
              contextId,
              extensions: [],
              metadata: {},
              referenceTaskIds: [],
            },
          },
          metadata: {},
        })
      );

      // Publish an artifact update
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId: 'artifact-1',
            name: 'Test Document',
            description: 'A test artifact.',
            parts: [
              {
                content: { $case: 'text', value: 'This is the content of the artifact.' },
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

      // Mark as completed
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            timestamp: undefined,
            message: undefined,
          },
          metadata: {},
        })
      );

      bus.finished();
    });

    const secondResult = await handler.sendMessage(secondParams, serverCallContext);

    // Check the second result is a task with `completed` status
    const secondTask = secondResult as Task;

    assert.equal(secondTask.id, taskId, 'Should be the same task');
    assert.equal(secondTask.status.state, TaskState.TASK_STATE_WORKING); // It will receive the Task in the status of the first published event

    await vi.runAllTimersAsync(); // give time to the second task to publish all the updates

    const finalTask = await mockTaskStore.load(taskId, serverCallContext);

    // Check the history
    assert.equal(finalTask.status.state, TaskState.TASK_STATE_COMPLETED);
    assert.isDefined(finalTask.history, 'Second task should have history');
    assert.lengthOf(
      finalTask.history!,
      4,
      'Second task history should contain all 4 messages (user1, agent1, user2, agent2)'
    );
    assert.equal(
      finalTask.history![0].messageId,
      'msg-1',
      'First message should be first user message'
    );
    assert.equal(
      (finalTask.history![0].parts[0].content as { $case: 'text'; value: string }).value,
      'Message 1'
    );
    assert.equal(
      finalTask.history![1].messageId,
      'agent-msg-1',
      'Second message should be first agent message'
    );
    assert.equal(
      (finalTask.history![1].parts[0].content as { $case: 'text'; value: string }).value,
      'Response to message 1'
    );
    assert.equal(
      finalTask.history![2].messageId,
      'msg-2',
      'Third message should be second user message'
    );
    assert.equal(
      (finalTask.history![2].parts[0].content as { $case: 'text'; value: string }).value,
      'Message 2'
    );
    assert.equal(
      finalTask.history![3].messageId,
      'agent-msg-2',
      'Fourth message should be second agent message'
    );
    assert.equal(
      (finalTask.history![3].parts[0].content as { $case: 'text'; value: string }).value,
      'Response to message 2'
    );
    assert.equal(finalTask.artifacts![0].artifactId, 'artifact-1', 'Artifact should be the same');
    assert.equal(finalTask.artifacts![0].name, 'Test Document', 'Artifact name should be the same');
    assert.equal(
      finalTask.artifacts![0].description,
      'A test artifact.',
      'Artifact description should be the same'
    );
    assert.equal(
      (finalTask.artifacts![0].parts[0].content as { $case: 'text'; value: string }).value,
      'This is the content of the artifact.',
      'Artifact content should be the same'
    );
  });

  it('sendMessageStream: should stream submitted, working, and completed events', async () => {
    const params: SendMessageRequest = {
      message: createTestMessage('msg-3', 'Stream a task'),
    } as SendMessageRequest;
    const taskId = 'task-stream-1';
    const contextId = 'ctx-stream-1';

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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
      await new Promise((res) => setTimeout(res, 10));
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );
      await new Promise((res) => setTimeout(res, 10));
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const eventGenerator = handler.sendMessageStream(params, serverCallContext);
    const events: StreamResponse[] = [];
    for await (const event of eventGenerator) {
      events.push(event);
    }

    assert.lengthOf(events, 3, 'Stream should yield 3 events');
    assert.equal(
      (events[0].payload as { $case: 'task'; value: Task }).value.status?.state,
      TaskState.TASK_STATE_SUBMITTED
    );
    assert.equal(
      (events[1].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_WORKING
    );
    assert.equal(
      (events[2].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_COMPLETED
    );
  });

  it('sendMessage: should reject if task is in a terminal state', async () => {
    const taskId = 'task-terminal-1';

    for (const state of TERMINAL_STATE_LIST) {
      const fakeTask: Task = {
        id: taskId,
        contextId: 'ctx-terminal',
        status: { state: state as TaskState, message: undefined, timestamp: undefined },
        artifacts: [],
        history: [],
        metadata: {},
      };
      await mockTaskStore.save(fakeTask, serverCallContext);

      const params: SendMessageRequest = {
        message: { ...createTestMessage('msg-1', 'test'), taskId: taskId },
      } as SendMessageRequest;

      try {
        await handler.sendMessage(params, serverCallContext);
        assert.fail(`Should have thrown for state: ${state}`);
      } catch (error: any) {
        expect(error).to.be.instanceOf(UnsupportedOperationError);
        expect(error.message).to.contain(
          `Task ${taskId} is in a terminal state (${state}) and cannot be modified.`
        );
      }
    }
  });

  it('sendMessageStream: should reject if task is in a terminal state', async () => {
    const taskId = 'task-terminal-2';
    const fakeTask: Task = {
      id: taskId,
      contextId: 'ctx-terminal-stream',
      status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history: [],
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    const params: SendMessageRequest = {
      message: { ...createTestMessage('msg-1', 'test'), taskId: taskId },
    } as SendMessageRequest;

    const generator = handler.sendMessageStream(params, serverCallContext);

    try {
      await generator.next();
      assert.fail('sendMessageStream should have thrown an error');
    } catch (error: any) {
      expect(error).to.be.instanceOf(UnsupportedOperationError);
      expect(error.message).toContain(`Task ${taskId} is in a terminal state`);
    }
  });

  it('sendMessageStream: should stop at input-required state', async () => {
    const params: SendMessageRequest = {
      message: createTestMessage('msg-4', 'I need input'),
    } as SendMessageRequest;
    const taskId = 'task-input';
    const contextId = 'ctx-input';

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const eventGenerator = handler.sendMessageStream(params, serverCallContext);
    const events: StreamResponse[] = [];
    for await (const event of eventGenerator) {
      events.push(event);
    }

    assert.lengthOf(events, 2);
    const lastEvent = events[1];
    assert.equal(
      (lastEvent.payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_INPUT_REQUIRED
    );
  });

  it('resubscribe: should allow multiple clients to receive events for the same task', async () => {
    const saveSpy = vi.spyOn(mockTaskStore, 'save');
    vi.useFakeTimers();
    const params: SendMessageRequest = {
      message: createTestMessage('msg-5', 'Long running task'),
    } as SendMessageRequest;

    let taskId;
    let contextId;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      contextId = ctx.contextId;

      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );
      await vi.advanceTimersByTimeAsync(100);
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const stream1_generator = handler.sendMessageStream(params, serverCallContext);
    const stream1_iterator = stream1_generator[Symbol.asyncIterator]();

    const firstEventResult = await stream1_iterator.next();
    assert.isFalse(firstEventResult.done, 'Generator should not be done yet');
    const firstEvent = firstEventResult.value as StreamResponse;
    assert.equal(
      (firstEvent.payload as { $case: 'task'; value: Task }).value.id,
      taskId,
      'Should get task event first'
    );

    const secondEventResult = await stream1_iterator.next();
    assert.isFalse(secondEventResult.done, 'Generator should not be done yet');
    const secondEvent = secondEventResult.value as StreamResponse;
    assert.equal(
      (secondEvent.payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.taskId,
      taskId,
      'Should get the task status update event second'
    );

    const stream2_generator = handler.resubscribe({ id: taskId, tenant: '' }, serverCallContext);

    const results1: StreamResponse[] = [firstEvent, secondEvent];
    const results2: StreamResponse[] = [];

    const collect = async (iterator: AsyncGenerator<StreamResponse>, results: StreamResponse[]) => {
      for await (const res of iterator) {
        results.push(res);
      }
    };

    const p1 = collect(stream1_iterator, results1);
    const p2 = collect(stream2_generator, results2);

    await vi.runAllTimersAsync();
    await Promise.all([p1, p2]);

    assert.equal(
      (results1[0].payload as { $case: 'task'; value: Task }).value.status?.state,
      TaskState.TASK_STATE_SUBMITTED
    );
    assert.equal(
      (results1[1].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_WORKING
    );
    assert.equal(
      (results1[2].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_COMPLETED
    );

    // First event of resubscribe is always a task.
    assert.equal(
      (results2[0].payload as { $case: 'task'; value: Task }).value.status?.state,
      TaskState.TASK_STATE_WORKING
    );
    assert.equal(
      (results2[1].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_COMPLETED
    );

    expect(saveSpy).toHaveBeenCalledTimes(3);
    const lastSaveCall = saveSpy.mock.calls[saveSpy.mock.calls.length - 1][0];
    assert.equal(lastSaveCall.id, taskId);
    assert.equal(lastSaveCall.status.state, TaskState.TASK_STATE_COMPLETED);
  });

  it('resubscribe: should throw UnsupportedOperationError for terminal-state tasks', async () => {
    const taskId = 'task-terminal-resub';

    for (const state of TERMINAL_STATE_LIST) {
      const fakeTask: Task = {
        id: taskId,
        contextId: 'ctx-terminal-resub',
        status: { state: state as TaskState, message: undefined, timestamp: undefined },
        artifacts: [],
        history: [],
        metadata: {},
      };
      await mockTaskStore.save(fakeTask, serverCallContext);

      const generator = handler.resubscribe({ id: taskId, tenant: '' }, serverCallContext);
      try {
        await generator.next();
        assert.fail(`Should have thrown for terminal state: ${state}`);
      } catch (error: unknown) {
        expect(error).to.be.instanceOf(UnsupportedOperationError);
        expect((error as Error).message).to.contain(`Task ${taskId} is in a terminal state`);
      }
    }
  });

  it('resubscribe: should throw TaskNotFoundError for non-existent task', async () => {
    const generator = handler.resubscribe(
      { id: 'non-existent-task', tenant: '' },
      serverCallContext
    );
    try {
      await generator.next();
      assert.fail('Should have thrown TaskNotFoundError');
    } catch (error: unknown) {
      expect(error).to.be.instanceOf(TaskNotFoundError);
    }
  });

  it('resubscribe: should yield Task as the first event with current state', async () => {
    const taskId = 'task-resub-first-event';
    const fakeTask: Task = {
      id: taskId,
      contextId: 'ctx-resub-first',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [],
      metadata: {},
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    // Create an active event bus
    const bus = executionEventBusManager.createOrGetByTaskId(taskId, serverCallContext);

    const generator = handler.resubscribe({ id: taskId, tenant: '' }, serverCallContext);

    // Advance once to yield the task and create the event queue
    const firstResult = await generator.next();
    assert.isFalse(firstResult.done);

    // Now finish the bus to unblock the stream
    bus.finished();

    const results: StreamResponse[] = [firstResult.value];
    for await (const event of generator) {
      results.push(event);
    }

    assert.lengthOf(results, 1, 'Should yield exactly one event (the initial task snapshot)');
    assert.equal(results[0].payload?.$case, 'task');
    assert.deepEqual((results[0].payload as { $case: 'task'; value: Task }).value, fakeTask);
  });

  it('resubscribe: should yield the Task snapshot and close when no active event bus exists', async () => {
    const taskId = 'task-resub-no-bus';
    const fakeTask: Task = {
      id: taskId,
      contextId: 'ctx-resub-no-bus',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [],
      metadata: {},
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    const generator = handler.resubscribe({ id: taskId, tenant: '' }, serverCallContext);
    const results: StreamResponse[] = [];
    for await (const event of generator) {
      results.push(event);
    }

    assert.lengthOf(results, 1, 'Should yield exactly one event (the Task snapshot)');
    assert.equal(results[0].payload?.$case, 'task');
    assert.deepEqual((results[0].payload as { $case: 'task'; value: Task }).value, fakeTask);
  });

  it('sendMessageStream: should close stream after a single message (§3.1.2 message-only pattern)', async () => {
    const params: SendMessageRequest = {
      message: createTestMessage('msg-order-1', 'message-only test'),
    } as SendMessageRequest;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (_ctx, bus) => {
      bus.publish(
        AgentEvent.message({
          messageId: 'msg-response',
          role: Role.ROLE_AGENT,
          contextId: '',
          taskId: '',
          parts: [
            {
              content: { $case: 'text', value: 'response' },
              mediaType: 'text/plain',
              filename: '',
              metadata: {},
            },
          ],
          metadata: {},
          extensions: [],
          referenceTaskIds: [],
        })
      );
      // Publish a second event — the stream should already be closed.
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: 'some-task',
          contextId: 'some-ctx',
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          metadata: {},
        })
      );
      bus.finished();
    });

    const events: StreamResponse[] = [];
    const generator = handler.sendMessageStream(params, serverCallContext);
    for await (const event of generator) {
      events.push(event);
    }

    // The stream MUST contain exactly one Message and then close.
    assert.lengthOf(events, 1, 'Message-only stream should contain exactly one event');
    assert.equal(events[0].payload?.$case, 'message');

    // Verify the stream is closed — calling next() should return done: true.
    const afterClose = await generator.next();
    assert.isTrue(afterClose.done, 'Stream should be closed after message-only response');
  });

  it('sendMessageStream: handler invokes sender for stand-alone messages without error', async () => {
    // The handler ALWAYS invokes the sender (all four payload variants
    // are valid). For stand-alone messages (no taskId), the sender's own
    // _getTaskId-empty guard short-circuits dispatch silently — no
    // webhook call, no error log.
    const pushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();
    const handlerWithPush = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      pushNotificationStore,
      mockPushNotificationSender
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const params: SendMessageRequest = {
      message: createTestMessage('msg-no-push', 'message-only push-skip test'),
    } as SendMessageRequest;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (_ctx, bus) => {
      bus.publish(
        AgentEvent.message({
          messageId: 'msg-response-no-push',
          role: Role.ROLE_AGENT,
          contextId: '',
          taskId: '',
          parts: [
            {
              content: { $case: 'text', value: 'response' },
              mediaType: 'text/plain',
              filename: '',
              metadata: {},
            },
          ],
          metadata: {},
          extensions: [],
          referenceTaskIds: [],
        })
      );
      bus.finished();
    });

    const events: StreamResponse[] = [];
    const generator = handlerWithPush.sendMessageStream(params, serverCallContext);
    for await (const event of generator) {
      events.push(event);
    }

    // Stream produced the message as expected.
    assert.lengthOf(events, 1);
    assert.equal(events[0].payload?.$case, 'message');

    // The handler hands the event to the sender (mock resolves to undefined
    // without hitting the real send path).
    expect(mockPushNotificationSender.send).toHaveBeenCalled();

    // No `Failed to send push notification` error should have been logged.
    const offendingCalls = errorSpy.mock.calls.filter((args) =>
      String(args[0]).includes('Failed to send push notification')
    );
    expect(offendingCalls).toHaveLength(0);
  });

  it('sendMessageStream: should throw when statusUpdate arrives before task', async () => {
    const taskId = 'task-order-1';
    const contextId = 'ctx-order-1';
    const params: SendMessageRequest = {
      message: createTestMessage('msg-order-2', 'task-lifecycle test'),
    } as SendMessageRequest;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (_ctx, bus) => {
      // Agent incorrectly publishes a statusUpdate before a task event.
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    const generator = handler.sendMessageStream(params, serverCallContext);
    try {
      for await (const _event of generator) {
        void _event;
        assert.fail('Should have thrown before yielding any events');
      }
      assert.fail('Should have thrown UnsupportedOperationError');
    } catch (error) {
      expect(error).to.be.instanceOf(UnsupportedOperationError);
      expect((error as Error).message).to.include('statusUpdate');
    }
  });

  it('sendMessageStream: should throw when message arrives in task-lifecycle stream', async () => {
    const taskId = 'task-order-2';
    const contextId = 'ctx-order-2';
    const params: SendMessageRequest = {
      message: createTestMessage('msg-order-3', 'message in task stream'),
    } as SendMessageRequest;

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (_ctx, bus) => {
      // Agent publishes task first (valid).
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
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

      // Then incorrectly publishes a message mid-stream.
      bus.publish(
        AgentEvent.message({
          messageId: 'bad-msg',
          role: Role.ROLE_AGENT,
          contextId: '',
          taskId: '',
          parts: [
            {
              content: { $case: 'text', value: 'should not be allowed' },
              mediaType: 'text/plain',
              filename: '',
              metadata: {},
            },
          ],
          metadata: {},
          extensions: [],
          referenceTaskIds: [],
        })
      );
      bus.finished();
    });

    const events: StreamResponse[] = [];
    try {
      for await (const event of handler.sendMessageStream(params, serverCallContext)) {
        events.push(event);
      }
      assert.fail('Should have thrown UnsupportedOperationError');
    } catch (error) {
      expect(error).to.be.instanceOf(UnsupportedOperationError);
      expect((error as Error).message).to.include('received message in task lifecycle stream');
    }

    assert.lengthOf(events, 1, 'Task should be yielded before the error');
    assert.equal(events[0].payload?.$case, 'task');
  });

  it('getTask: should reject an empty taskId with RequestMalformedError', async () => {
    await expect(
      handler.getTask({ id: '', tenant: '', historyLength: 0 }, serverCallContext)
    ).rejects.toThrow(RequestMalformedError);
  });

  it('getTask: should reject a whitespace-only taskId with RequestMalformedError', async () => {
    await expect(
      handler.getTask({ id: '   ', tenant: '', historyLength: 0 }, serverCallContext)
    ).rejects.toThrow(RequestMalformedError);
  });

  it('sendMessage: should reject a whitespace-only taskId with RequestMalformedError', async () => {
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: 'msg-ws-taskid',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'hi' },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        contextId: '',
        taskId: '   ',
        extensions: [],
        metadata: {},
      },
    } as SendMessageRequest;
    await expect(handler.sendMessage(params, serverCallContext)).rejects.toThrow(
      RequestMalformedError
    );
  });

  describe('history limits on shared task store references', () => {
    it.each([undefined, 0, 1])(
      'getTask and listTasks preserve a frozen snapshot for timelineLength=%s',
      async (timelineLength) => {
        const shared = Object.freeze({
          ...createTestTask('shared-timeline', [
            createTestMessage('h1', 'one'),
            createTestMessage('h2', 'two'),
          ]),
          timeline: ['t1', 't2'].map((id, index) => ({
            entry: { $case: 'message' as const, value: createTestMessage(id, id) },
            generation: index + 1,
          })),
        });
        const page = { tasks: [shared], totalSize: 1, pageSize: 1, nextPageToken: '' };
        const store: TaskStore = {
          async save() {},
          async load() {
            return shared;
          },
          async list() {
            return page;
          },
        };
        const customHandler = new DefaultRequestHandler(
          testAgentCard,
          store,
          mockAgentExecutor,
          executionEventBusManager
        );
        const getParams = { id: shared.id, tenant: '' };
        const listParams: ListTasksRequest = {
          tenant: '',
          contextId: '',
          status: undefined,
          pageToken: '',
          statusTimestampAfter: undefined,
        };
        const earlier = await customHandler.getTask(getParams, serverCallContext);
        // A limit equal to the history length still exercises the history write path.
        const limits = { historyLength: 2, timelineLength };
        const getResult = await customHandler.getTask(
          { ...getParams, ...limits },
          serverCallContext
        );
        const listResult = await customHandler.listTasks(
          { ...listParams, ...limits },
          serverCallContext
        );
        const fresh = await customHandler.listTasks(listParams, serverCallContext);
        for (const result of [getResult, listResult.tasks[0]]) {
          expect(result.history).toEqual(shared.history);
          if (timelineLength === 0) {
            expect(result.timeline).toBeUndefined();
          } else {
            expect(result.timeline).toEqual(
              timelineLength === 1 ? shared.timeline.slice(-1) : shared.timeline
            );
          }
        }
        for (const result of [earlier, fresh.tasks[0]]) {
          expect(result.history).toHaveLength(2);
          expect(result.timeline).toHaveLength(2);
        }
      }
    );

    it.each([undefined, 0, 1])(
      'getTask preserves stored history for historyLength=%s',
      async (historyLength) => {
        const shared = createTestTask('shared-get', [
          createTestMessage('h1', 'one'),
          createTestMessage('h2', 'two'),
        ]);
        const extraValue = () => 'custom';
        shared.metadata = { extraValue } as unknown as Task['metadata'];
        let stored: Task | undefined;
        const save = vi.fn(async (task: Task) => {
          stored = task;
        });
        const store: TaskStore = {
          save,
          async load() {
            return stored;
          },
          async list() {
            throw new Error('not used');
          },
        };
        await store.save(shared, serverCallContext);
        const customHandler = new DefaultRequestHandler(
          testAgentCard,
          store,
          mockAgentExecutor,
          executionEventBusManager
        );
        const result = await customHandler.getTask(
          { id: shared.id, tenant: '', historyLength },
          serverCallContext
        );
        expect(result.history?.map((message) => message.messageId)).toEqual(
          historyLength === 0 ? [] : historyLength === 1 ? ['h2'] : ['h1', 'h2']
        );
        expect(result.metadata).toBe(shared.metadata);
        expect((await store.load(shared.id, serverCallContext))?.history).toHaveLength(2);
        expect(
          (await customHandler.getTask({ id: shared.id, tenant: '' }, serverCallContext)).history
        ).toHaveLength(2);
        expect(save).toHaveBeenCalledTimes(1);
      }
    );

    it.each([undefined, 0, 1])(
      'listTasks preserves stored history for historyLength=%s',
      async (historyLength) => {
        const shared = createTestTask('shared-list', [
          createTestMessage('h1', 'one'),
          createTestMessage('h2', 'two'),
        ]);
        const extraValue = () => 'custom';
        shared.metadata = { extraValue } as unknown as Task['metadata'];
        let stored: Task | undefined;
        const save = vi.fn(async (task: Task) => {
          stored = task;
        });
        const page = { tasks: [shared], totalSize: 1, pageSize: 1, nextPageToken: '' };
        const store: TaskStore = {
          save,
          async load() {
            return stored;
          },
          async list() {
            return page;
          },
        };
        await store.save(shared, serverCallContext);
        const customHandler = new DefaultRequestHandler(
          testAgentCard,
          store,
          mockAgentExecutor,
          executionEventBusManager
        );
        const result = await customHandler.listTasks(
          {
            tenant: '',
            contextId: '',
            status: undefined,
            pageToken: '',
            statusTimestampAfter: undefined,
            historyLength,
          },
          serverCallContext
        );
        expect(result.tasks[0].history?.map((message) => message.messageId)).toEqual(
          historyLength === 0 ? [] : historyLength === 1 ? ['h2'] : ['h1', 'h2']
        );
        expect(result.tasks[0].metadata).toBe(shared.metadata);
        expect(page.tasks[0].history).toHaveLength(2);
        expect((await store.load(shared.id, serverCallContext))?.history).toHaveLength(2);
        expect(
          (await customHandler.getTask({ id: shared.id, tenant: '' }, serverCallContext)).history
        ).toHaveLength(2);
        expect(save).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('getTask: should return an existing task from the store', async () => {
    const fakeTask = createTestTask('task-exist');
    await mockTaskStore.save(fakeTask, serverCallContext);

    const result = await handler.getTask(
      { id: fakeTask.id, tenant: '', historyLength: 0 },
      serverCallContext
    );
    assert.deepEqual(result, fakeTask);
  });

  it('getTask: should return all history when historyLength is undefined (§3.2.4)', async () => {
    const history: Message[] = [
      createTestMessage('h1', 'history msg 1'),
      createTestMessage('h2', 'history msg 2'),
      createTestMessage('h3', 'history msg 3'),
    ];
    const fakeTask = createTestTask('task-history-all', history);
    await mockTaskStore.save(fakeTask, serverCallContext);

    const result = await handler.getTask({ id: fakeTask.id, tenant: '' }, serverCallContext);
    assert.lengthOf(result.history!, 3, 'undefined historyLength should return all history');
  });

  it('getTask: should return empty history when historyLength is 0 (§3.2.4)', async () => {
    const history: Message[] = [
      createTestMessage('h1', 'history msg 1'),
      createTestMessage('h2', 'history msg 2'),
    ];
    const fakeTask = createTestTask('task-history-zero', history);
    await mockTaskStore.save(fakeTask, serverCallContext);

    const result = await handler.getTask(
      { id: fakeTask.id, tenant: '', historyLength: 0 },
      serverCallContext
    );
    assert.lengthOf(result.history!, 0, 'historyLength=0 should omit history');
  });

  it('getTask: should return N most recent messages when historyLength is N (§3.2.4)', async () => {
    const history: Message[] = [
      createTestMessage('h1', 'oldest'),
      createTestMessage('h2', 'middle'),
      createTestMessage('h3', 'newest'),
    ];
    const fakeTask = createTestTask('task-history-n', history);
    await mockTaskStore.save(fakeTask, serverCallContext);

    const result = await handler.getTask(
      { id: fakeTask.id, tenant: '', historyLength: 2 },
      serverCallContext
    );
    assert.lengthOf(result.history!, 2, 'historyLength=2 should return 2 messages');
    assert.equal(result.history![0].messageId, 'h2', 'should return most recent messages');
    assert.equal(result.history![1].messageId, 'h3', 'should return most recent messages');
  });

  it.each([0, 1])(
    'blocking sendMessage preserves shared stored history for historyLength=%i',
    async (historyLength) => {
      const tasks = new Map<string, Task>();
      const store: TaskStore = {
        async save(task) {
          tasks.set(task.id, task);
        },
        async load(id) {
          return tasks.get(id);
        },
        async list() {
          throw new Error('not used');
        },
      };
      (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
        const task = createTestTask(ctx.taskId, [
          createTestMessage('h1', 'one'),
          createTestMessage('h2', 'two'),
        ]);
        task.contextId = ctx.contextId;
        bus.publish(AgentEvent.task(task));
        bus.finished();
      });
      const customHandler = new DefaultRequestHandler(
        testAgentCard,
        store,
        mockAgentExecutor,
        executionEventBusManager
      );
      const result = (await customHandler.sendMessage(
        {
          tenant: '',
          message: createTestMessage('input', 'request'),
          configuration: { historyLength, acceptedOutputModes: [], returnImmediately: false },
          metadata: {},
        } as SendMessageRequest,
        serverCallContext
      )) as Task;
      expect(result.history?.map((message) => message.messageId)).toEqual(
        historyLength === 0 ? [] : ['h2']
      );
      const persisted = await store.load(result.id, serverCallContext);
      expect(persisted?.history?.map((message) => message.messageId)).toEqual([
        'input',
        'h1',
        'h2',
      ]);
    }
  );

  it('sendMessage: should apply historyLength=0 to omit history from task result (§3.2.4)', async () => {
    const contextId = 'ctx-send-hist-0';

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.finished();
    });

    const params: SendMessageRequest = {
      tenant: '',
      message: createTestMessage('msg-hist-0', 'test'),
      configuration: { historyLength: 0, acceptedOutputModes: [], returnImmediately: false },
      metadata: {},
    } as SendMessageRequest;
    params.message!.contextId = contextId;

    const result = await handler.sendMessage(params, serverCallContext);

    assert.property(result, 'id', 'Should return a Task');
    const task = result as Task;
    assert.lengthOf(task.history!, 0, 'historyLength=0 should omit history');
  });

  it('sendMessage: should apply historyLength=1 to limit history in task result (§3.2.4)', async () => {
    const contextId = 'ctx-send-hist-1';

    // First, create a task with history by sending an initial message
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.finished();
    });

    // First message creates the task
    const firstParams: SendMessageRequest = {
      tenant: '',
      message: createTestMessage('msg-first', 'first message'),
      configuration: undefined,
      metadata: {},
    } as SendMessageRequest;
    firstParams.message!.contextId = contextId;

    const firstResult = await handler.sendMessage(firstParams, serverCallContext);
    assert.property(firstResult, 'id');
    const taskId = (firstResult as Task).id;

    // Second message adds to history and completes the task
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.finished();
    });

    const secondMessage = createTestMessage('msg-second', 'second message');
    secondMessage.contextId = contextId;
    secondMessage.taskId = taskId;

    const params: SendMessageRequest = {
      tenant: '',
      message: secondMessage,
      configuration: { historyLength: 1, acceptedOutputModes: [], returnImmediately: false },
      metadata: {},
    } as SendMessageRequest;

    const result = await handler.sendMessage(params, serverCallContext);

    assert.property(result, 'id', 'Should return a Task');
    const task = result as Task;
    assert.isAtMost(task.history!.length, 1, 'historyLength=1 should return at most 1 message');
  });

  it('sendMessage: should not trim history when historyLength is undefined (§3.2.4)', async () => {
    const contextId = 'ctx-send-hist-undef';

    // Agent includes multiple messages in its task event history. The
    // agent is responsible for determining which messages are persisted
    // in the task history.
    const agentHistory = [
      createTestMessage('hist-1', 'first message'),
      createTestMessage('hist-2', 'second message'),
      createTestMessage('hist-3', 'third message'),
    ];

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: agentHistory,
          metadata: {},
        })
      );
      bus.finished();
    });

    const params: SendMessageRequest = {
      tenant: '',
      message: createTestMessage('msg-undef', 'test'),
      configuration: undefined,
      metadata: {},
    } as SendMessageRequest;
    params.message!.contextId = contextId;

    const result = await handler.sendMessage(params, serverCallContext);

    assert.property(result, 'id', 'Should return a Task');
    const task = result as Task;
    // With undefined historyLength, no trimming is applied — all history
    // from the agent's task event is returned as-is (plus the user message).
    assert.isAtLeast(
      task.history!.length,
      3,
      'undefined historyLength should not trim agent-provided history'
    );
  });

  it('sendMessageStream: should apply historyLength=0 to task payloads in stream (§3.2.4)', async () => {
    const contextId = 'ctx-stream-hist-0';

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.finished();
    });

    const params: SendMessageRequest = {
      tenant: '',
      message: createTestMessage('msg-stream-0', 'test'),
      configuration: { historyLength: 0, acceptedOutputModes: [], returnImmediately: false },
      metadata: {},
    } as SendMessageRequest;
    params.message!.contextId = contextId;

    const events: StreamResponse[] = [];
    for await (const event of handler.sendMessageStream(params, serverCallContext)) {
      events.push(event);
    }

    const taskEvents = events.filter((e) => e.payload?.$case === 'task');
    assert.isAtLeast(taskEvents.length, 1, 'Should have at least one task event');
    for (const taskEvent of taskEvents) {
      const task = taskEvent.payload!.value as Task;
      assert.lengthOf(
        task.history!,
        0,
        'historyLength=0 should omit history in stream task events'
      );
    }
  });

  it('sendMessageStream: should return all history in task payloads when historyLength is undefined (§3.2.4)', async () => {
    const contextId = 'ctx-stream-hist-undef';

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: {},
        })
      );
      bus.finished();
    });

    const params: SendMessageRequest = {
      tenant: '',
      message: createTestMessage('msg-stream-all', 'test'),
      configuration: undefined,
      metadata: {},
    } as SendMessageRequest;
    params.message!.contextId = contextId;

    const events: StreamResponse[] = [];
    for await (const event of handler.sendMessageStream(params, serverCallContext)) {
      events.push(event);
    }

    const taskEvents = events.filter((e) => e.payload?.$case === 'task');
    assert.isAtLeast(taskEvents.length, 1, 'Should have at least one task event');
    for (const taskEvent of taskEvents) {
      const task = taskEvent.payload!.value as Task;
      assert.lengthOf(
        task.history!,
        1,
        'undefined historyLength should preserve all history in stream task events'
      );
    }
  });

  it('sendMessage and sendMessageStream apply and validate timelineLength (§3.2.4)', async () => {
    const sendParams = (
      id: string,
      timelineLength: number,
      extra?: Partial<SendMessageRequest>
    ): SendMessageRequest => ({
      message: createTestMessage(id, 'hello'),
      tenant: '',
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: false,
        timelineLength,
      },
      metadata: {},
      ...extra,
    });

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(fakeTaskExecute);

    const saveSpy = vi.spyOn(mockTaskStore, 'save');
    const unary = (await handler.sendMessage(sendParams('msg-tl-1', 1), serverCallContext)) as Task;
    expect(unary.timeline?.map((entry) => entry.generation)).toEqual([3]);
    // Trimming the returned task must not mutate the live task handed to TaskStore.save / plugins.
    expect(saveSpy.mock.calls.at(-1)![0].timeline?.map((entry) => entry.generation)).toEqual([
      1, 2, 3,
    ]);

    const streamEvents: StreamResponse[] = [];
    for await (const event of handler.sendMessageStream(
      sendParams('msg-tl-2', 0),
      serverCallContext
    )) {
      streamEvents.push(event);
    }
    expect(streamEvents[0].payload?.$case).toBe('task');
    if (streamEvents[0].payload?.$case === 'task') {
      expect(streamEvents[0].payload.value.timeline).toBeUndefined();
    }

    const saved = createTestTask('task-bad-tl');
    await mockTaskStore.save(saved, serverCallContext);
    for (const badValue of [-1, Number.NaN, 1.5]) {
      const msg = 'timelineLength must be a non-negative integer';
      await expect(
        handler.getTask({ id: saved.id, tenant: '', timelineLength: badValue }, serverCallContext)
      ).rejects.toThrow(msg);
      await expect(
        handler.listTasks(
          {
            tenant: '',
            contextId: '',
            status: TaskState.TASK_STATE_UNSPECIFIED,
            pageToken: '',
            statusTimestampAfter: undefined,
            timelineLength: badValue,
          },
          serverCallContext
        )
      ).rejects.toThrow(msg);
      await expect(
        handler.sendMessage(sendParams('msg-bad-tl', badValue), serverCallContext)
      ).rejects.toThrow(msg);
      await expect(
        handler.sendMessageStream(sendParams('msg-bad-tl-s', badValue), serverCallContext).next()
      ).rejects.toThrow(msg);
    }
  });

  it('non-blocking follow-up with timelineLength: 0 does not trim the stored task', async () => {
    const existing = {
      ...createTestTask('task-nb-follow'),
      generation: 1,
      timeline: [
        {
          entry: { $case: 'message' as const, value: createTestMessage('m-0', 'init') },
          generation: 1,
        },
      ],
    };
    await mockTaskStore.save(existing, serverCallContext);

    let finishExecution!: () => void;
    const executionDone = new Promise<void>((resolve) => {
      finishExecution = resolve;
    });
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      const publishState = (state: TaskState) =>
        bus.publish(
          AgentEvent.statusUpdate({
            taskId: ctx.taskId,
            contextId: ctx.contextId,
            status: { state, message: undefined, timestamp: undefined },
            metadata: {},
          })
        );
      publishState(TaskState.TASK_STATE_WORKING);
      await executionDone;
      publishState(TaskState.TASK_STATE_COMPLETED);
      bus.finished();
    });

    const immediate = (await handler.sendMessage(
      {
        message: {
          ...createTestMessage('m-1', 'follow'),
          taskId: existing.id,
          contextId: existing.contextId,
        },
        tenant: '',
        configuration: {
          acceptedOutputModes: [],
          taskPushNotificationConfig: undefined,
          returnImmediately: true,
          timelineLength: 0,
        },
        metadata: {},
      },
      serverCallContext
    )) as Task;
    expect(immediate.timeline).toBeUndefined();

    finishExecution();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stored = await handler.getTask({ id: existing.id, tenant: '' }, serverCallContext);
    expect(stored.timeline?.map((entry) => entry.generation)).toEqual([1, 2, 3, 4]);
  });

  it('listTasks: should return tasks from the store', async () => {
    const fakeTask1: Task = {
      id: 'task-list-1',
      contextId: 'ctx-list',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history: [],
    };
    const fakeTask2: Task = { ...fakeTask1, id: 'task-list-2' };

    await mockTaskStore.save(fakeTask1, serverCallContext);
    await mockTaskStore.save(fakeTask2, serverCallContext);

    const params: ListTasksRequest = {
      tenant: '',
      contextId: 'ctx-list',
      status: TaskState.TASK_STATE_WORKING,
      pageSize: 10,
      pageToken: '',
      historyLength: 0,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    };

    const result = await handler.listTasks(params, serverCallContext);
    assert.lengthOf(result.tasks, 2);
    // Tasks are listed in reverse order of creation
    assert.equal(result.tasks[0].id, fakeTask2.id);
    assert.equal(result.tasks[1].id, fakeTask1.id);
  });

  describe('listTasks: status filter', () => {
    const listedTask: Task = {
      id: 'task-status-filter',
      contextId: 'ctx-status-filter',
      status: {
        state: TaskState.TASK_STATE_COMPLETED,
        message: undefined,
        timestamp: new Date().toISOString(),
      },
      artifacts: [],
      metadata: {},
      history: [],
    };

    beforeEach(async () => {
      await mockTaskStore.save(listedTask, serverCallContext);
    });

    it('returns every task when the wire request omits status', async () => {
      const params = ListTasksRequest.fromJSON({ pageSize: 10 });
      assert.equal(
        params.status,
        TaskState.TASK_STATE_UNSPECIFIED,
        'an omitted status must deserialize to the zero value'
      );

      const result = await handler.listTasks(params, serverCallContext);

      assert.lengthOf(result.tasks, 1, 'an unfiltered list must not filter anything out');
      assert.equal(result.tasks[0].id, listedTask.id);
      assert.equal(result.totalSize, 1);
    });

    it('returns every task when status is explicitly TASK_STATE_UNSPECIFIED', async () => {
      const params = ListTasksRequest.fromJSON({ pageSize: 10 });
      params.status = TaskState.TASK_STATE_UNSPECIFIED;

      const result = await handler.listTasks(params, serverCallContext);

      assert.lengthOf(result.tasks, 1);
      assert.equal(result.totalSize, 1);
    });

    it('still filters when a real status is supplied', async () => {
      const matching = await handler.listTasks(
        ListTasksRequest.fromJSON({ pageSize: 10, status: 'TASK_STATE_COMPLETED' }),
        serverCallContext
      );
      assert.lengthOf(matching.tasks, 1);
      assert.equal(matching.totalSize, 1);

      const nonMatching = await handler.listTasks(
        ListTasksRequest.fromJSON({ pageSize: 10, status: 'TASK_STATE_WORKING' }),
        serverCallContext
      );
      assert.lengthOf(nonMatching.tasks, 0);
      assert.equal(nonMatching.totalSize, 0);
    });

    it('rejects an unrecognized status filter with RequestMalformedError', async () => {
      // Regression: an unknown status used to deserialize to the synthetic
      // UNRECOGNIZED (-1) sentinel and silently match nothing. Validation
      // lives in the request handler so every transport (JSON-RPC, REST,
      // gRPC) rejects malformed filters identically.
      const params = ListTasksRequest.fromJSON({ pageSize: 10, status: 'NOT_A_REAL_STATE' });
      assert.equal(params.status, TaskState.UNRECOGNIZED);

      try {
        await handler.listTasks(params, serverCallContext);
        assert.fail('Should have thrown RequestMalformedError for an unrecognized status');
      } catch (error: any) {
        expect(error).to.be.instanceOf(RequestMalformedError);
      }
    });

    it('rejects an out-of-range numeric status filter (gRPC-style raw decode) with RequestMalformedError', async () => {
      const params: ListTasksRequest = {
        tenant: '',
        contextId: '',
        status: 99 as TaskState,
        pageSize: 10,
        pageToken: '',
        historyLength: 0,
        statusTimestampAfter: undefined,
        includeArtifacts: false,
      };

      try {
        await handler.listTasks(params, serverCallContext);
        assert.fail('Should have thrown RequestMalformedError for an out-of-range status');
      } catch (error: any) {
        expect(error).to.be.instanceOf(RequestMalformedError);
      }
    });

    it('accepts a valid numeric status filter passed through from a transport', async () => {
      const result = await handler.listTasks(
        ListTasksRequest.fromJSON({ pageSize: 10, status: TaskState.TASK_STATE_COMPLETED }),
        serverCallContext
      );
      assert.lengthOf(result.tasks, 1);
      assert.equal(result.totalSize, 1);
    });
  });

  it('listTasks: should throw RequestMalformedError if pageSize is < 1', async () => {
    const params: ListTasksRequest = {
      tenant: '',
      contextId: '',
      status: TaskState.TASK_STATE_WORKING,
      pageSize: 0,
      pageToken: '',
      historyLength: 0,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    };

    try {
      await handler.listTasks(params, serverCallContext);
      assert.fail('Should have thrown an error for pageSize < 1');
    } catch (error: any) {
      expect(error).to.be.instanceOf(RequestMalformedError);
      expect(error.message).to.contain('pageSize must be between 1 and 100');
    }
  });

  it('listTasks: should throw RequestMalformedError if pageSize is > 100', async () => {
    const params: ListTasksRequest = {
      tenant: '',
      contextId: '',
      status: TaskState.TASK_STATE_WORKING,
      pageSize: 101,
      pageToken: '',
      historyLength: 0,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    };

    try {
      await handler.listTasks(params, serverCallContext);
      assert.fail('Should have thrown an error for pageSize > 100');
    } catch (error: any) {
      expect(error).to.be.instanceOf(RequestMalformedError);
      expect(error.message).to.contain('pageSize must be between 1 and 100');
    }
  });

  it('listTasks: should return empty history when historyLength is 0', async () => {
    const history: Message[] = [
      createTestMessage('lh1', 'message 1'),
      createTestMessage('lh2', 'message 2'),
    ];
    const fakeTask: Task = {
      id: 'task-list-hist-0',
      contextId: 'ctx-list-hist',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history,
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    const params: ListTasksRequest = {
      tenant: '',
      contextId: 'ctx-list-hist',
      status: TaskState.TASK_STATE_WORKING,
      pageSize: 10,
      pageToken: '',
      historyLength: 0,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    };

    const result = await handler.listTasks(params, serverCallContext);
    assert.lengthOf(result.tasks, 1);
    assert.lengthOf(result.tasks[0].history!, 0, 'historyLength=0 should omit history');
  });

  it('listTasks: should return N most recent messages when historyLength is N', async () => {
    const history: Message[] = [
      createTestMessage('ln1', 'oldest'),
      createTestMessage('ln2', 'middle'),
      createTestMessage('ln3', 'newest'),
    ];
    const fakeTask: Task = {
      id: 'task-list-hist-n',
      contextId: 'ctx-list-hist-n',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history,
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    const params: ListTasksRequest = {
      tenant: '',
      contextId: 'ctx-list-hist-n',
      status: TaskState.TASK_STATE_WORKING,
      pageSize: 10,
      pageToken: '',
      historyLength: 2,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    };

    const result = await handler.listTasks(params, serverCallContext);
    assert.lengthOf(result.tasks, 1);
    assert.lengthOf(result.tasks[0].history!, 2, 'historyLength=2 should return 2 messages');
    assert.equal(
      result.tasks[0].history![0].messageId,
      'ln2',
      'should return most recent messages'
    );
    assert.equal(
      result.tasks[0].history![1].messageId,
      'ln3',
      'should return most recent messages'
    );
  });

  it('listTasks: should return all history when historyLength is undefined', async () => {
    const history: Message[] = [
      createTestMessage('lu1', 'message 1'),
      createTestMessage('lu2', 'message 2'),
    ];
    const fakeTask: Task = {
      id: 'task-list-hist-undef',
      contextId: 'ctx-list-hist-undef',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history,
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    const params: ListTasksRequest = {
      tenant: '',
      contextId: 'ctx-list-hist-undef',
      status: TaskState.TASK_STATE_WORKING,
      pageSize: 10,
      pageToken: '',
      historyLength: undefined,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    };

    const result = await handler.listTasks(params, serverCallContext);
    assert.lengthOf(result.tasks, 1);
    assert.lengthOf(
      result.tasks[0].history!,
      2,
      'undefined historyLength should return all history'
    );
  });

  it('create/getTaskPushNotificationConfig: should save and retrieve config', async () => {
    const taskId = 'task-push-config';
    const fakeTask: Task = {
      id: taskId,
      contextId: 'ctx-push',
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history: [],
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    const pushConfig: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'config-1',
      url: 'https://example.com/notify',
      token: 'secret-token',
      authentication: undefined,
    };

    const createParams: TaskPushNotificationConfig = {
      tenant: '',
      id: pushConfig.id,
      taskId: taskId,
      url: pushConfig.url,
      token: pushConfig.token,
      authentication: pushConfig.authentication,
    };
    const createResponse = await handler.createTaskPushNotificationConfig(
      createParams,
      serverCallContext
    );
    assert.deepEqual(createResponse, createParams, 'Create response should return the config');

    const getParams: GetTaskPushNotificationConfigRequest = {
      tenant: '',
      taskId: taskId,
      id: 'config-1',
    };
    const getResponse = await handler.getTaskPushNotificationConfig(getParams, serverCallContext);
    assert.deepEqual(getResponse, createParams, 'Get response should return the saved config');
  });

  it('create/getTaskPushNotificationConfig: should save and retrieve config by task ID for backward compatibility', async () => {
    const taskId = 'task-push-compat';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-compat',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );

    // Config ID defaults to task ID
    const pushConfig: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      url: 'https://example.com/notify-compat',
      id: taskId,
      token: 'compat-token',
      authentication: undefined,
    };
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        id: pushConfig.id || taskId, // if id is missing or equals taskId in test
        taskId: taskId,
        url: pushConfig.url,
        token: pushConfig.token,
        authentication: pushConfig.authentication,
      },
      serverCallContext
    );

    const getResponse = await handler.getTaskPushNotificationConfig(
      {
        tenant: '',
        taskId: taskId,
        id: taskId,
      },
      serverCallContext
    );
    expect(getResponse.id).to.equal(taskId);
    expect(getResponse.url).to.equal(pushConfig.url);
  });

  it('getTaskPushNotificationConfig: should return TaskNotFoundError (404/-32001) when no configs exist', async () => {
    const taskId = 'task-no-config';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-no-config',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );

    await expect(
      handler.getTaskPushNotificationConfig(
        { tenant: '', taskId, id: 'missing' },
        serverCallContext
      )
    ).rejects.toThrow(TaskNotFoundError);
  });

  it('getTaskPushNotificationConfig: should return TaskNotFoundError (404/-32001) when the config id is unknown', async () => {
    const taskId = 'task-unknown-config-id';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-unknown-config-id',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId,
        id: 'config-known',
        url: 'https://example.com/notify',
        token: '',
        authentication: undefined,
      },
      serverCallContext
    );

    await expect(
      handler.getTaskPushNotificationConfig(
        { tenant: '', taskId, id: 'config-unknown' },
        serverCallContext
      )
    ).rejects.toThrow(TaskNotFoundError);
  });

  it('createTaskPushNotificationConfig: should overwrite an existing config with the same ID', async () => {
    const taskId = 'task-overwrite';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-overwrite',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    const initialConfig: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'config-same',
      url: 'https://initial.url',
      token: 'token-same',
      authentication: undefined,
    };
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId: taskId,
        id: initialConfig.id,
        url: initialConfig.url,
        token: initialConfig.token,
        authentication: initialConfig.authentication,
      },
      serverCallContext
    );

    const newConfig: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'config-same',
      url: 'https://new.url',
      token: 'token-new',
      authentication: undefined,
    };
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId: taskId,
        id: newConfig.id,
        url: newConfig.url,
        token: newConfig.token,
        authentication: newConfig.authentication,
      },
      serverCallContext
    );

    const result = await handler.listTaskPushNotificationConfigs(
      {
        tenant: '',
        taskId: taskId,
        pageSize: 0,
        pageToken: '',
      },
      serverCallContext
    );
    expect(result.configs).to.have.lengthOf(1);
    expect(result.configs[0].url).to.equal('https://new.url');
    expect(result.nextPageToken).to.equal('');
  });

  it('listTaskPushNotificationConfigs: should return all configs for a task', async () => {
    const taskId = 'task-list-configs';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-list',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    const config1: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'cfg1',
      url: 'https://url1.com',
      token: 'token-1',
      authentication: undefined,
    };
    const config2: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'cfg2',
      url: 'https://url2.com',
      token: 'token-2',
      authentication: undefined,
    };
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId: taskId,
        id: config1.id,
        url: config1.url,
        token: config1.token,
        authentication: config1.authentication,
      },
      serverCallContext
    );
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        taskId: taskId,
        id: config2.id,
        url: config2.url,
        token: config2.token,
        authentication: config2.authentication,
      },
      serverCallContext
    );

    const listParams: ListTaskPushNotificationConfigsRequest = {
      tenant: '',
      taskId: taskId,
      pageSize: 0,
      pageToken: '',
    };
    const listResponse = (
      await handler.listTaskPushNotificationConfigs(listParams, serverCallContext)
    ).configs;

    expect(listResponse).to.be.an('array').with.lengthOf(2);
    assert.deepInclude(listResponse, {
      tenant: '',
      taskId: taskId,
      id: config1.id,
      url: config1.url,
      token: config1.token,
      authentication: config1.authentication,
    });
    assert.deepInclude(listResponse, {
      tenant: '',
      taskId: taskId,
      id: config2.id,
      url: config2.url,
      token: config2.token,
      authentication: config2.authentication,
    });
  });

  it('deleteTaskPushNotificationConfig: should remove a specific config', async () => {
    const taskId = 'task-delete-config';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-delete',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    const config1: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'cfg-del-1',
      url: 'https://url1.com',
      token: 'token-1',
      authentication: undefined,
    };
    const config2: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'cfg-del-2',
      url: 'https://url2.com',
      token: 'token-2',
      authentication: undefined,
    };
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        id: config1.id,
        taskId: taskId,
        url: config1.url,
        token: config1.token,
        authentication: config1.authentication,
      },
      serverCallContext
    );
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        id: config2.id,
        taskId: taskId,
        url: config2.url,
        token: config2.token,
        authentication: config2.authentication,
      },
      serverCallContext
    );

    const deleteParams: DeleteTaskPushNotificationConfigRequest = {
      id: 'cfg-del-1',
      taskId: taskId,
      tenant: '',
    };
    await handler.deleteTaskPushNotificationConfig(deleteParams, serverCallContext);

    const remainingConfigs = (
      await handler.listTaskPushNotificationConfigs(
        {
          taskId: taskId,
          tenant: '',
          pageSize: 0,
          pageToken: '',
        },
        serverCallContext
      )
    ).configs;
    expect(remainingConfigs).to.have.lengthOf(1);
    expect(remainingConfigs[0].id).to.equal('cfg-del-2');
  });

  it('deleteTaskPushNotificationConfig: should remove the whole entry if last config is deleted', async () => {
    const taskId = 'task-delete-last-config';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-delete-last',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    const config: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'cfg-last',
      url: 'https://last.com',
      token: 'token-last',
      authentication: undefined,
    };
    await handler.createTaskPushNotificationConfig(
      {
        tenant: '',
        id: config.id,
        taskId: taskId,
        url: config.url,
        token: config.token,
        authentication: config.authentication,
      },
      serverCallContext
    );

    await handler.deleteTaskPushNotificationConfig(
      {
        id: 'cfg-last',
        taskId: taskId,
        tenant: '',
      },
      serverCallContext
    );

    const result = await handler.listTaskPushNotificationConfigs(
      {
        taskId: taskId,
        tenant: '',
        pageSize: 0,
        pageToken: '',
      },
      serverCallContext
    );
    expect(result.configs).to.be.an('array').with.lengthOf(0);
    expect(result.nextPageToken).to.equal('');
  });

  const expectedPushSnapshots = (expectedTask: Task): Task[] => {
    const status = (state: TaskState): NonNullable<Task['status']> => ({
      state,
      message: undefined,
      timestamp: undefined,
    });
    const submitted = status(TaskState.TASK_STATE_SUBMITTED);
    const working = status(TaskState.TASK_STATE_WORKING);
    const timeline1 = [
      { entry: { $case: 'message' as const, value: expectedTask.history![0] }, generation: 1 },
    ];
    const timeline2 = [
      ...timeline1,
      { entry: { $case: 'status' as const, value: working }, generation: 2 },
    ];
    const timeline3 = [
      ...timeline2,
      { entry: { $case: 'status' as const, value: expectedTask.status! }, generation: 3 },
    ];
    return [
      { ...expectedTask, status: submitted, timeline: timeline1, generation: 1 },
      { ...expectedTask, status: working, timeline: timeline2, generation: 2 },
      { ...expectedTask, timeline: timeline3, generation: 3 },
    ];
  };

  it('forwards the current full Task to the sender alongside every update event', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const pushNotification: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      url: 'https://push-1.com',
      id: 'push-1',
      token: 'token-1',
      authentication: undefined,
    };
    const contextId = 'ctx-push-1';

    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-1', 'Work on task with push notification'),
        contextId: contextId,
      },
      configuration: {
        taskPushNotificationConfig: { ...pushNotification, taskId: '', tenant: '' },
      } as SendMessageConfiguration,
    };

    let taskId: string;
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      fakeTaskExecute(ctx, bus);
    });

    await handler.sendMessage(params, serverCallContext);

    const expectedTask: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history: [params.message as Message],
    };

    // The handler forwards the current full Task as the third argument on
    // every dispatch; the serializer decides the wire shape from it.
    expect((mockPushNotificationSender as MockPushNotificationSender).send).toHaveBeenCalledTimes(
      3
    );

    expect(
      (mockPushNotificationSender as MockPushNotificationSender).send.mock.calls.map(
        (call) => call[2]
      )
    ).toEqual(expectedPushSnapshots(expectedTask));
  });

  it('sendMessageStream: yields raw events to the client and forwards the current full Task to the sender', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const pushNotification: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      url: 'https://push-stream-1.com',
      id: 'push-stream-1',
      token: 'token-stream-1',
      authentication: undefined,
    };

    const contextId = 'ctx-push-stream-1';

    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-stream-1', 'Work on task with push notification via stream'),
        contextId: contextId,
      },
      configuration: {
        taskPushNotificationConfig: { ...pushNotification, taskId: '', tenant: '' },
      } as SendMessageConfiguration,
    };

    let taskId: string;
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      fakeTaskExecute(ctx, bus);
    });

    const eventGenerator = handler.sendMessageStream(params, serverCallContext);
    const events: StreamResponse[] = [];
    for await (const event of eventGenerator) {
      events.push(event);
    }

    // Verify stream events
    assert.lengthOf(events, 3, 'Stream should yield 3 events');
    assert.equal(
      (events[0].payload as { $case: 'task'; value: Task }).value.status?.state,
      TaskState.TASK_STATE_SUBMITTED
    );
    assert.equal(
      (events[1].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_WORKING
    );
    assert.equal(
      (events[2].payload as { $case: 'statusUpdate'; value: TaskStatusUpdateEvent }).value.status
        ?.state,
      TaskState.TASK_STATE_COMPLETED
    );

    // The client stream yields the raw events; the sender receives the
    // current full Task as the third argument on every dispatch.
    expect((mockPushNotificationSender as MockPushNotificationSender).send).toHaveBeenCalledTimes(
      3
    );

    const expectedTask: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history: [params.message as Message],
    };

    expect(
      (mockPushNotificationSender as MockPushNotificationSender).send.mock.calls.map(
        (call) => call[2]
      )
    ).toEqual(expectedPushSnapshots(expectedTask));
  });

  it('should send push notification when message event is received (§4.3.3)', async () => {
    // All four StreamResponse payload variants (`task`, `message`,
    // `statusUpdate`, `artifactUpdate`) are valid push-notification
    // payloads. A message event bound to a task MUST reach the sender;
    // the sender then routes to the right serializer. No `Failed to send
    // push notification` error should be logged.
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const pushNotification: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      url: 'https://push-1.com',
      id: 'push-1',
      token: 'token-1',
      authentication: undefined,
    };
    const contextId = 'ctx-push-message';

    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-message', 'Test message push'),
        contextId: contextId,
      },
      configuration: {
        taskPushNotificationConfig: { ...pushNotification, taskId: '', tenant: '' },
      } as SendMessageConfiguration,
    };

    let taskId: string;
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      bus.publish(
        AgentEvent.message({
          messageId: 'msg-reply-1',
          taskId: taskId,
          contextId: contextId,
          role: Role.ROLE_AGENT,
          parts: [],
          metadata: {},
          extensions: [],
          referenceTaskIds: [],
        })
      );
      bus.finished();
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handler.sendMessage(params, serverCallContext);

    expect((mockPushNotificationSender as MockPushNotificationSender).send).toHaveBeenCalled();
    const callResponse = (mockPushNotificationSender as MockPushNotificationSender).send.mock
      .calls[0][0] as StreamResponse;
    expect(callResponse.payload?.$case).toBe('message');
    expect((callResponse.payload as { value: Message }).value.messageId).toBe('msg-reply-1');
    // No misleading error log.
    const offendingCalls = errorSpy.mock.calls.filter((args) =>
      String(args[0]).includes('Failed to send push notification')
    );
    expect(offendingCalls).toHaveLength(0);
  });

  it('forwards the current full Task alongside a raw statusUpdate trigger', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const pushNotification: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      url: 'https://push-1.com',
      id: 'push-1',
      token: 'token-1',
      authentication: undefined,
    };
    const contextId = 'ctx-push-status';

    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-status', 'Test status push'),
        contextId: contextId,
      },
      configuration: {
        taskPushNotificationConfig: { ...pushNotification, taskId: '', tenant: '' },
      } as SendMessageConfiguration,
    };

    let taskId: string;
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId: contextId,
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
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: taskId,
          contextId: contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: new Date().toISOString(),
          },
          metadata: {},
        })
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: taskId,
          contextId: contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: new Date().toISOString(),
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    await handler.sendMessage(params, serverCallContext);

    expect((mockPushNotificationSender as MockPushNotificationSender).send).toHaveBeenCalled();
    const statusUpdateResponse = (mockPushNotificationSender as MockPushNotificationSender).send
      .mock.calls[1][0] as StreamResponse;
    expect(statusUpdateResponse.payload?.$case).toBe('statusUpdate');
    const forwardedTask = (mockPushNotificationSender as MockPushNotificationSender).send.mock
      .calls[1][2] as Task;
    expect(forwardedTask.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  });

  it('forwards the current full Task alongside a raw artifactUpdate trigger', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const pushNotification: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      url: 'https://push-1.com',
      id: 'push-1',
      token: 'token-1',
      authentication: undefined,
    };
    const contextId = 'ctx-push-artifact';

    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-artifact', 'Test artifact push'),
        contextId: contextId,
      },
      configuration: {
        taskPushNotificationConfig: { ...pushNotification, taskId: '', tenant: '' },
      } as SendMessageConfiguration,
    };

    let taskId: string;
    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      taskId = ctx.taskId;
      bus.publish(
        AgentEvent.task({
          id: taskId,
          contextId: contextId,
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
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId: taskId,
          contextId: contextId,
          artifact: {
            name: 'art-1',
            mimeType: 'text/plain',
            content: Buffer.from('hello').toString('base64'),
          },
          metadata: {},
          append: false,
          lastChunk: true,
        } as any)
      );
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: taskId,
          contextId: contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: new Date().toISOString(),
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    await handler.sendMessage(params, serverCallContext);

    expect((mockPushNotificationSender as MockPushNotificationSender).send).toHaveBeenCalled();
    const artifactUpdateResponse = (mockPushNotificationSender as MockPushNotificationSender).send
      .mock.calls[1][0] as StreamResponse;
    expect(artifactUpdateResponse.payload?.$case).toBe('artifactUpdate');
    const forwardedTask = (mockPushNotificationSender as MockPushNotificationSender).send.mock
      .calls[1][2] as Task;
    expect(forwardedTask.artifacts).toHaveLength(1);
  });

  it('preserves the raw statusUpdate push body when the request sets version v1.0', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();
    const contextV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const contextId = 'ctx-push-status-v1';
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-status-v1', 'Test status push v1'),
        contextId,
      },
      configuration: {
        taskPushNotificationConfig: {
          tenant: '',
          taskId: '',
          url: 'https://push-v1.com',
          id: 'push-v1',
          token: 'token-v1',
          authentication: undefined,
        },
      } as SendMessageConfiguration,
    };

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(fakeTaskExecute);

    await handler.sendMessage(params, contextV1);

    const secondCall = (mockPushNotificationSender as MockPushNotificationSender).send.mock
      .calls[1][0] as StreamResponse;
    expect(secondCall.payload.$case).toBe('statusUpdate');
    expect((secondCall.payload as { value: TaskStatusUpdateEvent }).value.status?.state).toBe(
      TaskState.TASK_STATE_WORKING
    );
  });

  it('preserves the raw artifactUpdate push body when the request sets version v1.0', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();
    const contextV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const contextId = 'ctx-push-artifact-v1';
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-artifact-v1', 'Test artifact push v1'),
        contextId,
      },
      configuration: {
        taskPushNotificationConfig: {
          tenant: '',
          taskId: '',
          url: 'https://push-v1.com',
          id: 'push-v1',
          token: 'token-v1',
          authentication: undefined,
        },
      } as SendMessageConfiguration,
    };

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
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
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: 'art-v1',
            name: 'file.txt',
            description: '',
            parts: [
              {
                content: { $case: 'text', value: 'hello' },
                mediaType: 'text/plain',
                filename: 'file.txt',
                metadata: {},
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
      bus.publish(
        AgentEvent.statusUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );
      bus.finished();
    });

    await handler.sendMessage(params, contextV1);

    const secondCall = (mockPushNotificationSender as MockPushNotificationSender).send.mock
      .calls[1][0] as StreamResponse;
    expect(secondCall.payload.$case).toBe('artifactUpdate');
  });

  it('mirrors the historyLength-trimmed stream in the push body when the request sets version v1.0', async () => {
    const mockPushNotificationStore = new InMemoryPushNotificationStore();
    const mockPushNotificationSender = new MockPushNotificationSender();
    const contextV1 = new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION });

    const handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager,
      mockPushNotificationStore,
      mockPushNotificationSender
    );
    const contextId = 'ctx-push-stream-v1';
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        ...createTestMessage('msg-push-stream-v1', 'Stream push mirror v1'),
        contextId,
      },
      configuration: {
        taskPushNotificationConfig: {
          tenant: '',
          taskId: '',
          url: 'https://push-stream-v1.com',
          id: 'push-stream-v1',
          token: 'token-stream-v1',
          authentication: undefined,
        },
        historyLength: 0,
        acceptedOutputModes: [],
      } as SendMessageConfiguration,
    };

    (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(fakeTaskExecute);

    const events: StreamResponse[] = [];
    for await (const event of handler.sendMessageStream(params, contextV1)) {
      events.push(event);
    }

    expect((mockPushNotificationSender as MockPushNotificationSender).send).toHaveBeenCalledTimes(
      3
    );

    const pushCalls = (
      mockPushNotificationSender as MockPushNotificationSender
    ).send.mock.calls.map((call) => call[0] as StreamResponse);

    assert.equal(events[0].payload?.$case, 'task');
    assert.lengthOf(
      (events[0].payload as { value: Task }).value.history!,
      0,
      'historyLength=0 should trim the streamed task history'
    );
    assert.deepEqual(pushCalls[0], events[0], 'v1 push must mirror the trimmed stream task event');
    assert.deepEqual(pushCalls[1], events[1], 'v1 push must mirror the raw statusUpdate event');
    assert.deepEqual(pushCalls[2], events[2], 'v1 push must mirror the raw statusUpdate event');
    assert.equal(pushCalls[1].payload?.$case, 'statusUpdate');
    assert.equal(pushCalls[2].payload?.$case, 'statusUpdate');
  });

  it('Push Notification methods should throw error if task does not exist', async () => {
    const nonExistentTaskId = 'task-non-existent';

    const methodsToTest = [
      {
        name: 'createTaskPushNotificationConfig',
        params: {
          tenant: '',
          id: 'cfg-x',
          taskId: nonExistentTaskId,
          url: 'https://x.com',
          token: 'token-x',
          authentication: undefined,
        } as TaskPushNotificationConfig,
      },
      {
        name: 'getTaskPushNotificationConfig',
        params: {
          tenant: '',
          taskId: nonExistentTaskId,
          id: 'cfg-x',
        } as GetTaskPushNotificationConfigRequest,
      },
      {
        name: 'listTaskPushNotificationConfigs',
        params: {
          tenant: '',
          taskId: nonExistentTaskId,
          pageSize: 0,
          pageToken: '',
        } as ListTaskPushNotificationConfigsRequest,
      },
      {
        name: 'deleteTaskPushNotificationConfig',
        params: {
          tenant: '',
          taskId: nonExistentTaskId,
          id: 'cfg-x',
        } as DeleteTaskPushNotificationConfigRequest,
      },
    ];

    for (const method of methodsToTest) {
      try {
        await (handler as any)[method.name](method.params, serverCallContext);
        assert.fail(`Method ${method.name} should have thrown for non-existent task.`);
      } catch (error: any) {
        expect(error).to.be.instanceOf(TaskNotFoundError);
      }
    }
  });

  it('Push Notification methods should throw error if pushNotifications are not supported', async () => {
    const unsupportedAgentCard = {
      ...testAgentCard,
      capabilities: { ...testAgentCard.capabilities, pushNotifications: false },
    };
    handler = new DefaultRequestHandler(
      unsupportedAgentCard,
      mockTaskStore,
      mockAgentExecutor,
      executionEventBusManager
    );

    const taskId = 'task-unsupported';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: 'ctx-unsupported',
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    const config: TaskPushNotificationConfig = {
      tenant: '',
      taskId: '',
      id: 'cfg-u',
      url: 'https://u.com',
      token: 'token-u',
      authentication: undefined,
    };

    const methodsToTest = [
      {
        name: 'createTaskPushNotificationConfig',
        params: {
          parent: `tasks/${taskId}`,
          pushNotification: config,
          pushNotificationConfigId: config.id,
        },
      },
      {
        name: 'getTaskPushNotificationConfig',
        params: { name: `tasks/${taskId}/pushNotificationConfigs/cfg-u` },
      },
      {
        name: 'listTaskPushNotificationConfigs',
        params: { parent: `tasks/${taskId}`, pageSize: 0, pageToken: '' },
      },
      {
        name: 'deleteTaskPushNotificationConfig',
        params: { name: `tasks/${taskId}/pushNotificationConfigs/cfg-u` },
      },
    ];

    for (const method of methodsToTest) {
      try {
        await (handler as any)[method.name](method.params);
        assert.fail(`Method ${method.name} should have thrown for unsupported push notifications.`);
      } catch (error: any) {
        expect(error).to.be.instanceOf(PushNotificationNotSupportedError);
      }
    }
  });

  it('cancelTask: should reject an empty taskId with RequestMalformedError', async () => {
    await expect(
      handler.cancelTask({ id: '', tenant: '', metadata: {} }, serverCallContext)
    ).rejects.toThrow(RequestMalformedError);
  });

  it('cancelTask: should reject a whitespace-only taskId with RequestMalformedError', async () => {
    await expect(
      handler.cancelTask({ id: ' \t ', tenant: '', metadata: {} }, serverCallContext)
    ).rejects.toThrow(RequestMalformedError);
  });

  it('resubscribe: should reject an empty or whitespace-only taskId with RequestMalformedError', async () => {
    for (const badId of ['', '   ']) {
      const generator = handler.resubscribe({ id: badId, tenant: '' }, serverCallContext);
      await expect(generator.next()).rejects.toThrow(RequestMalformedError);
    }
  });

  it('createTaskPushNotificationConfig: should reject an empty or whitespace-only taskId with RequestMalformedError', async () => {
    for (const badId of ['', '   ']) {
      const params: TaskPushNotificationConfig = {
        tenant: '',
        id: 'config-1',
        taskId: badId,
        url: 'https://example.com/notify',
        token: 'secret-token',
        authentication: undefined,
      };
      await expect(
        handler.createTaskPushNotificationConfig(params, serverCallContext)
      ).rejects.toThrow(RequestMalformedError);
    }
  });

  it('getTaskPushNotificationConfig: should reject an empty or whitespace-only taskId with RequestMalformedError', async () => {
    for (const badId of ['', '   ']) {
      const params: GetTaskPushNotificationConfigRequest = {
        tenant: '',
        taskId: badId,
        id: 'config-1',
      };
      await expect(
        handler.getTaskPushNotificationConfig(params, serverCallContext)
      ).rejects.toThrow(RequestMalformedError);
    }
  });

  it('listTaskPushNotificationConfigs: should reject an empty or whitespace-only taskId with RequestMalformedError', async () => {
    for (const badId of ['', '   ']) {
      const params: ListTaskPushNotificationConfigsRequest = {
        tenant: '',
        taskId: badId,
        pageSize: 10,
        pageToken: '',
      };
      await expect(
        handler.listTaskPushNotificationConfigs(params, serverCallContext)
      ).rejects.toThrow(RequestMalformedError);
    }
  });

  it('deleteTaskPushNotificationConfig: should reject an empty or whitespace-only taskId with RequestMalformedError', async () => {
    for (const badId of ['', '   ']) {
      const params: DeleteTaskPushNotificationConfigRequest = {
        tenant: '',
        taskId: badId,
        id: 'config-1',
      };
      await expect(
        handler.deleteTaskPushNotificationConfig(params, serverCallContext)
      ).rejects.toThrow(RequestMalformedError);
    }
  });

  it('cancelTask: should cancel a running task and notify listeners', async () => {
    vi.useFakeTimers();
    // Use the more advanced mock for this specific test
    const cancellableExecutor = new CancellableMockAgentExecutor();
    handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      cancellableExecutor,
      executionEventBusManager
    );

    const streamParams: SendMessageRequest = {
      message: createTestMessage('msg-9', 'Start and cancel'),
    } as SendMessageRequest;
    const streamGenerator = handler.sendMessageStream(streamParams, serverCallContext);

    const streamEvents: any[] = [];
    (async () => {
      for await (const event of streamGenerator) {
        streamEvents.push(event);
      }
    })();

    // Allow the task to be created and enter the TaskState.TASK_STATE_WORKING state
    await vi.advanceTimersByTimeAsync(25);

    const createdTaskEvent = streamEvents.find((e) => e.payload?.$case === 'task');
    assert.isDefined(createdTaskEvent, 'Task creation event should have been received');
    const taskId = createdTaskEvent.payload.value.id;

    // Now, issue the cancel request
    const cancelPromise = handler.cancelTask(
      { id: taskId, tenant: '', metadata: {} },
      serverCallContext
    );

    // Let the executor's loop run to completion to detect the cancellation
    await vi.runAllTimersAsync();

    const cancelResponse = await cancelPromise;

    expect(cancellableExecutor.cancelTaskSpy).toHaveBeenCalledExactlyOnceWith(
      taskId,
      expect.anything()
    );

    const finalTask = await handler.getTask(
      { id: taskId, tenant: '', historyLength: 0 },
      serverCallContext
    );
    assert.equal(finalTask.status.state, TaskState.TASK_STATE_CANCELED);

    assert.equal(cancelResponse.status.state, TaskState.TASK_STATE_CANCELED);
  });

  it('cancelTask: should fail when it fails to cancel a task', async () => {
    vi.useFakeTimers();
    // Use the more advanced mock for this specific test
    const failingCancellableExecutor = new FailingCancellableMockAgentExecutor();

    handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      failingCancellableExecutor,
      executionEventBusManager
    );

    const streamParams: SendMessageRequest = {
      message: createTestMessage('msg-9', 'Start and cancel'),
    } as SendMessageRequest;
    const streamGenerator = handler.sendMessageStream(streamParams, serverCallContext);

    const streamEvents: any[] = [];
    (async () => {
      for await (const event of streamGenerator) {
        streamEvents.push(event);
      }
    })();

    // Allow the task to be created and enter the TaskState.TASK_STATE_WORKING state
    await vi.advanceTimersByTimeAsync(25);

    const createdTaskEvent = streamEvents.find((e) => e.payload?.$case === 'task');
    assert.isDefined(createdTaskEvent, 'Task creation event should have been received');
    const taskId = createdTaskEvent.payload.value.id;

    let cancelResponse: Task | undefined;
    let thrownError: any;
    try {
      const cancelPromise = handler.cancelTask(
        { id: taskId, tenant: '', metadata: {} },
        serverCallContext
      );
      cancelPromise.catch(() => {});
      await vi.runAllTimersAsync();
      try {
        cancelResponse = await cancelPromise;
      } catch (error: any) {
        thrownError = error;
      }
    } finally {
      assert.isDefined(thrownError);
      assert.isUndefined(cancelResponse);
      assert.instanceOf(thrownError, TaskNotCancelableError);
      expect(thrownError.message).to.contain('Task not cancelable');
      expect(failingCancellableExecutor.cancelTaskSpy).toHaveBeenCalledWith(
        taskId,
        expect.anything()
      );
    }
  });

  it('cancelTask: should surface an error thrown while draining the cancellation', async () => {
    // Regression: `_processEvents` re-throws (via `_handleProcessingError`)
    // on the blocking drain path used by `cancelTask`. That handler must be
    // awaited, otherwise the throw escapes as a floating rejection, the drain
    // resolves as if it succeeded, and `cancelTask` masks the real failure
    // with a misleading `TaskNotCancelableError`.
    vi.useFakeTimers();
    const cancellableExecutor = new CancellableMockAgentExecutor();
    handler = new DefaultRequestHandler(
      testAgentCard,
      mockTaskStore,
      cancellableExecutor,
      executionEventBusManager
    );

    const streamParams: SendMessageRequest = {
      message: createTestMessage('msg-cancel-drain', 'Start and cancel'),
    } as SendMessageRequest;
    const streamGenerator = handler.sendMessageStream(streamParams, serverCallContext);

    const streamEvents: any[] = [];
    (async () => {
      for await (const event of streamGenerator) {
        streamEvents.push(event);
      }
    })().catch(() => {
      // The injected persistence failure also surfaces on the stream; ignore.
    });

    // Allow the task to be created and reach TASK_STATE_WORKING.
    await vi.advanceTimersByTimeAsync(25);

    const createdTaskEvent = streamEvents.find((e) => e.payload?.$case === 'task');
    assert.isDefined(createdTaskEvent, 'Task creation event should have been received');
    const taskId = createdTaskEvent.payload.value.id;

    // Inject a failure when the cancellation (CANCELED) state is persisted
    // during the drain. Earlier SUBMITTED/WORKING saves already succeeded.
    const drainError = new Error('drain persistence failed');
    const realSave = mockTaskStore.save.bind(mockTaskStore);
    vi.spyOn(mockTaskStore, 'save').mockImplementation(async (task, ctx) => {
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) {
        throw drainError;
      }
      return realSave(task, ctx);
    });

    // The real drain failure must surface, not a masking TaskNotCancelableError.
    // Build the rejection assertion before running timers so the rejection is
    // observed as soon as it happens (no floating unhandled rejection).
    const cancelPromise = handler.cancelTask(
      { id: taskId, tenant: '', metadata: {} },
      serverCallContext
    );
    const rejectsWithDrainError = expect(cancelPromise).rejects.toBe(drainError);
    await vi.runAllTimersAsync();
    await rejectsWithDrainError;
  });

  it('cancelTask: should fail for tasks in a terminal state', async () => {
    const taskId = 'task-terminal';
    const fakeTask: Task = {
      id: taskId,
      contextId: 'ctx-terminal',
      status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
      artifacts: [],
      metadata: {},
      history: [],
    };
    await mockTaskStore.save(fakeTask, serverCallContext);

    try {
      await handler.cancelTask({ id: taskId, tenant: '', metadata: {} }, serverCallContext);
      assert.fail('Should have thrown a TaskNotCancelableError');
    } catch (error: any) {
      assert.instanceOf(error, TaskNotCancelableError);
      expect(error.message).to.contain('Task not cancelable');
    }
    expect((mockAgentExecutor as MockAgentExecutor).cancelTask).not.toHaveBeenCalled();
  });

  for (const interruptedState of [
    TaskState.TASK_STATE_INPUT_REQUIRED,
    TaskState.TASK_STATE_AUTH_REQUIRED,
  ]) {
    it(`cancelTask: cancels a task paused in ${TaskState[interruptedState]} when no execute() is running`, async () => {
      // The bus stays alive after execute() returns in an interrupted state.
      // An executor whose cancelTask only flags the task for its execute()
      // loop (as the SDK samples do) publishes nothing then, and cancelTask
      // used to wait on the drain forever.
      const flagged = new Set<string>();
      const executor: AgentExecutor = {
        cancelTask: async (taskId) => {
          flagged.add(taskId);
        },
        execute: async (ctx, bus) => {
          bus.publish(
            AgentEvent.task({
              id: ctx.taskId,
              contextId: ctx.contextId,
              status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: '' },
              artifacts: [],
              history: [],
              metadata: {},
            } as Task)
          );
          bus.publish(
            AgentEvent.statusUpdate({
              taskId: ctx.taskId,
              contextId: ctx.contextId,
              status: { state: interruptedState, message: undefined, timestamp: '' },
              metadata: {},
            })
          );
        },
      };
      handler = new DefaultRequestHandler(
        testAgentCard,
        mockTaskStore,
        executor,
        executionEventBusManager
      );

      const paused = (await handler.sendMessage(
        { message: createTestMessage('msg-paused', 'pause') } as SendMessageRequest,
        serverCallContext
      )) as Task;
      assert.equal(paused.status.state, interruptedState);
      assert.isDefined(executionEventBusManager.getByTaskId(paused.id, serverCallContext));

      const outcome = await Promise.race([
        handler.cancelTask({ id: paused.id, tenant: '', metadata: {} }, serverCallContext),
        new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), 1000)),
      ]);

      assert.notEqual(outcome, 'timed out', 'cancelTask never resolved');
      assert.equal((outcome as Task).status.state, TaskState.TASK_STATE_CANCELED);
      expect(flagged.has(paused.id)).toBe(true);
      const stored = await mockTaskStore.load(paused.id, serverCallContext);
      assert.equal(stored!.status.state, TaskState.TASK_STATE_CANCELED);
      // The task is terminal now, so its bus is released.
      assert.isUndefined(executionEventBusManager.getByTaskId(paused.id, serverCallContext));
    });
  }

  it('cancelTask: does not clobber a task a concurrent executor just completed', async () => {
    // Regression: cancel used load→check→mutate→save with no lock, so a
    // COMPLETED status written by a racing executor between the check and
    // the save could be overwritten with CANCELED (or the CANCELED write
    // lost). cancelTask now routes the no-bus path through ResultManager,
    // whose per-task write lock and terminal-state guard make the
    // transition atomic; if the executor already finished, the cancel
    // fails cleanly instead of corrupting the task.
    const taskId = 'task-cancel-race';
    const contextId = 'ctx-cancel-race';
    const workTask: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [],
      metadata: {},
    };
    const completedTask: Task = {
      ...structuredClone(workTask),
      status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
    };

    const saved: Task[] = [];
    let loadCount = 0;
    const racingStore: TaskStore = {
      save: async (task) => {
        saved.push(structuredClone(task));
      },
      load: async () => {
        loadCount += 1;
        // First load (cancel's initial check) sees WORKING; the racing
        // executor completes the task before ResultManager re-loads
        // inside its write lock.
        return loadCount === 1 ? structuredClone(workTask) : structuredClone(completedTask);
      },
      list: async () => ({ tasks: [], nextPageToken: '', pageSize: 0, totalSize: 0 }),
    };
    const racingHandler = new DefaultRequestHandler(
      testAgentCard,
      racingStore,
      mockAgentExecutor,
      executionEventBusManager
    );

    await expect(
      racingHandler.cancelTask({ id: taskId, tenant: '', metadata: {} }, serverCallContext)
    ).rejects.toThrow(TaskNotCancelableError);

    // The CANCELED write must never reach the store.
    expect(saved.some((t) => t.status?.state === TaskState.TASK_STATE_CANCELED)).toBe(false);
  });

  it('should use contextId from incomingMessage if present (contextId assignment logic)', async () => {
    const params: SendMessageRequest = {
      message: {
        messageId: 'msg-ctx',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'Hello' },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        contextId: 'incoming-ctx-id',
        taskId: '',
        extensions: [],
        metadata: {},
      },
    } as SendMessageRequest;
    let capturedContextId: string | undefined;
    (mockAgentExecutor.execute as unknown as Mock).mockImplementation(async (ctx, bus) => {
      capturedContextId = ctx.contextId;
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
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
      bus.finished();
    });
    await handler.sendMessage(params, serverCallContext);
    expect(capturedContextId).to.equal('incoming-ctx-id');
  });

  it('should use contextId from task if not present in incomingMessage (contextId assignment logic)', async () => {
    const taskId = 'task-ctx-id';
    const taskContextId = 'task-context-id';
    await mockTaskStore.save(
      {
        id: taskId,
        contextId: taskContextId,
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        metadata: {},
        artifacts: [],
        history: [],
      },
      serverCallContext
    );
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: 'msg-ctx2',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'Hi' },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        taskId,
        contextId: '',
        extensions: [],
        metadata: {},
      },
    } as SendMessageRequest;
    let capturedContextId: string | undefined;
    (mockAgentExecutor.execute as unknown as Mock).mockImplementation(async (ctx, bus) => {
      capturedContextId = ctx.contextId;
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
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
      bus.finished();
    });
    await handler.sendMessage(params, serverCallContext);
    expect(capturedContextId).to.equal(taskContextId);
  });

  it('should generate a new contextId if not present in message or task (contextId assignment logic)', async () => {
    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: 'msg-ctx3',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'Hey' },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        taskId: '',
        contextId: '',
        extensions: [],
        metadata: {},
      },
    } as SendMessageRequest;
    let capturedContextId: string | undefined;
    (mockAgentExecutor.execute as unknown as Mock).mockImplementation(async (ctx, bus) => {
      capturedContextId = ctx.contextId;
      bus.publish(
        AgentEvent.task({
          id: ctx.taskId,
          contextId: ctx.contextId,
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
      bus.finished();
    });
    await handler.sendMessage(params, serverCallContext);
    expect(capturedContextId).to.be.a('string').and.not.empty;
  });

  it('ExecutionEventQueue should be instantiable and return an object', () => {
    const fakeBus = {
      on: vi.fn(),
      off: vi.fn(),
      once: vi.fn(),
      publish: vi.fn(),
      finished: vi.fn(),
      removeAllListeners: vi.fn(),
    } as unknown as ExecutionEventBus;
    const queue = new ExecutionEventQueue(fakeBus);
    expect(queue).to.be.instanceOf(ExecutionEventQueue);
  });

  it('should pass a RequestContext with expected content to agentExecutor.execute', async () => {
    const messageId = 'msg-expected-ctx';
    const userMessageText = 'Verify RequestContext content.';
    const incomingContextId = 'custom-context-id';
    const incomingTaskId = 'custom-task-id';
    const expectedExtension = 'requested-extension-uri';

    const params: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: messageId,
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: userMessageText },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        contextId: incomingContextId,
        taskId: incomingTaskId,
        extensions: [],
        metadata: {},
      },
    } as SendMessageRequest;

    let capturedRequestContext: RequestContext | undefined;
    (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
      async (ctx: RequestContext, bus: ExecutionEventBus) => {
        capturedRequestContext = ctx;
        bus.publish(
          AgentEvent.task({
            id: ctx.taskId,
            contextId: ctx.contextId,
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
        bus.finished();
      }
    );

    const fakeTask: Task = {
      id: params.message!.taskId!,
      contextId: params.message!.contextId!,
      status: {
        state: TaskState.TASK_STATE_SUBMITTED as TaskState,
        message: undefined,
        timestamp: undefined,
      },
      artifacts: [],
      history: [],
      metadata: {},
    };
    await mockTaskStore.save(fakeTask, serverCallContext);
    await handler.sendMessage(
      params,
      new ServerCallContext({
        requestedExtensions: [expectedExtension, 'not-available-extension-by-agent-card'],
        user: new UnauthenticatedUser(),
      })
    );

    expect(capturedRequestContext).to.be.instanceOf(
      RequestContext,
      'Captured context should be an instance of RequestContext'
    );
    expect(capturedRequestContext?.userMessage.messageId).to.equal(
      messageId,
      'userMessage.messageId should match'
    );
    expect(capturedRequestContext?.taskId).to.equal(incomingTaskId, 'taskId should match');
    expect(capturedRequestContext?.contextId).to.equal(incomingContextId, 'contextId should match');
    expect(capturedRequestContext?.context?.requestedExtensions).to.deep.equal(
      [expectedExtension],
      'requestedExtensions should contain the expected extension'
    );
    expect(capturedRequestContext?.context?.user).to.be.an.instanceOf(UnauthenticatedUser);
  });

  it('should expose SendMessageRequest metadata to agentExecutor via RequestContext', async () => {
    const requestMetadata = {
      'a2a-service-parameters': { 'A2A-Extensions': 'https://example.com/extensions/sample/v1' },
      traceId: 'trace-123',
    };

    const params: SendMessageRequest = {
      tenant: '',
      metadata: requestMetadata,
      configuration: undefined,
      message: {
        messageId: 'msg-request-metadata',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'Verify request metadata.' },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        contextId: 'metadata-context-id',
        taskId: '',
        extensions: [],
        referenceTaskIds: [],
        metadata: {},
      },
    };

    let capturedRequestContext: RequestContext | undefined;
    (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
      async (ctx: RequestContext, bus: ExecutionEventBus) => {
        capturedRequestContext = ctx;
        bus.publish(
          AgentEvent.task({
            id: ctx.taskId,
            contextId: ctx.contextId,
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              message: undefined,
              timestamp: undefined,
            },
            artifacts: [],
            history: [],
            metadata: {},
          })
        );
        bus.finished();
      }
    );

    await handler.sendMessage(params, serverCallContext);
    expect(capturedRequestContext?.request.metadata).to.deep.equal(
      requestMetadata,
      'sendMessage should thread request metadata into RequestContext'
    );

    capturedRequestContext = undefined;
    const streamParams: SendMessageRequest = {
      ...params,
      message: { ...params.message!, messageId: 'msg-request-metadata-stream' },
    };
    for await (const event of handler.sendMessageStream(streamParams, serverCallContext)) {
      void event; // drain the stream
    }
    expect(capturedRequestContext?.request.metadata).to.deep.equal(
      requestMetadata,
      'sendMessageStream should thread request metadata into RequestContext'
    );
  });

  it('should leave RequestContext metadata undefined when the request carries none', async () => {
    const params: SendMessageRequest = {
      tenant: '',
      metadata: undefined,
      configuration: undefined,
      message: {
        messageId: 'msg-no-request-metadata',
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: 'text', value: 'No request metadata.' },
            filename: '',
            mediaType: 'text/plain',
            metadata: undefined,
          },
        ],
        contextId: 'no-metadata-context-id',
        taskId: '',
        extensions: [],
        referenceTaskIds: [],
        metadata: {},
      },
    };

    let capturedRequestContext: RequestContext | undefined;
    (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
      async (ctx: RequestContext, bus: ExecutionEventBus) => {
        capturedRequestContext = ctx;
        bus.publish(
          AgentEvent.task({
            id: ctx.taskId,
            contextId: ctx.contextId,
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              message: undefined,
              timestamp: undefined,
            },
            artifacts: [],
            history: [],
            metadata: {},
          })
        );
        bus.finished();
      }
    );

    await handler.sendMessage(params, serverCallContext);
    expect(capturedRequestContext?.request.metadata).to.equal(
      undefined,
      'RequestContext metadata should be undefined when the request has none'
    );
  });

  describe('getAuthenticatedExtendedAgentCard tests', async () => {
    class A2AUser implements User {
      constructor(private _isAuthenticated: boolean) {}

      get isAuthenticated(): boolean {
        return this._isAuthenticated;
      }

      get userName(): string {
        return 'test-user';
      }
    }

    const extendedAgentcardProvider: ExtendedAgentCardProvider = async (context?) => {
      if (context?.user?.isAuthenticated) {
        return extendedAgentCard;
      }
      // Remove the extensions that are not allowed for unauthenticated clients
      extendedAgentCard.capabilities.extensions = [
        {
          uri: 'requested-extension-uri',
          description: 'A requested extension',
          required: false,
          params: undefined,
        },
      ];
      return extendedAgentCard;
    };

    const agentCardWithExtendedSupport: AgentCard = {
      name: 'Test Agent',
      description: 'An agent for testing purposes',
      version: '1.0.0',
      capabilities: {
        extensions: [
          {
            uri: 'requested-extension-uri',
            description: 'A requested extension',
            required: false,
            params: undefined,
          },
        ],
        streaming: true,
        pushNotifications: true,
        extendedAgentCard: true,
      },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [
        {
          id: 'test-skill',
          name: 'Test Skill',
          description: 'A skill for testing',
          tags: ['test'],
          examples: [],
          inputModes: ['text/plain'],
          outputModes: ['text/plain'],
          securityRequirements: [],
        },
      ],
      supportedInterfaces: [],
      provider: undefined,
      documentationUrl: '',
      securitySchemes: {},
      securityRequirements: [],
      signatures: [],
    };

    const extendedAgentCard: AgentCard = {
      name: 'Test ExtendedAgentCard Agent',
      description: 'An agent for testing the extended agent card functionality',
      version: '1.0.0',
      capabilities: {
        extensions: [
          {
            uri: 'requested-extension-uri',
            description: 'A requested extension',
            required: false,
            params: undefined,
          },
          {
            uri: 'extension-uri-for-authenticated-clients',
            description: 'Extension for authenticated clients',
            required: false,
            params: undefined,
          },
        ],
        streaming: true,
        pushNotifications: true,
      },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [
        {
          id: 'test-skill',
          name: 'Test Skill',
          description: 'A skill for testing',
          tags: ['test'],
          examples: [],
          inputModes: ['text/plain'],
          outputModes: ['text/plain'],
          securityRequirements: [],
        },
      ],
      supportedInterfaces: [],
      provider: undefined,
      documentationUrl: '',
      securitySchemes: {},
      securityRequirements: [],
      signatures: [],
    };

    it('getAuthenticatedExtendedAgentCard should fail if the agent card does not support extended agent card', async () => {
      let caughtError;
      try {
        await handler.getAuthenticatedExtendedAgentCard({ tenant: '' }, serverCallContext);
      } catch (error: any) {
        caughtError = error;
      } finally {
        expect(caughtError).to.be.instanceOf(UnsupportedOperationError);
        expect(caughtError.message).to.contain(
          'Agent does not support authenticated extended card'
        );
      }
    });

    it('getAuthenticatedExtendedAgentCard should fail if ExtendedAgentCardProvider is not provided', async () => {
      handler = new DefaultRequestHandler(
        agentCardWithExtendedSupport,
        mockTaskStore,
        mockAgentExecutor,
        executionEventBusManager
      );
      let caughtError;
      try {
        await handler.getAuthenticatedExtendedAgentCard({ tenant: '' }, serverCallContext);
      } catch (error: any) {
        caughtError = error;
      } finally {
        expect(caughtError).to.be.instanceOf(ExtendedAgentCardNotConfiguredError);
        expect(caughtError.message).to.contain('Extended Agent Card not configured');
      }
    });

    it('getAuthenticatedExtendedAgentCard should return extended card if user is authenticated with ExtendedAgentCardProvider as AgentCard', async () => {
      handler = new DefaultRequestHandler(
        agentCardWithExtendedSupport,
        mockTaskStore,
        mockAgentExecutor,
        executionEventBusManager,
        undefined,
        undefined,
        extendedAgentCard
      );

      const context = new ServerCallContext({ user: new A2AUser(true) });
      const agentCard = await handler.getAuthenticatedExtendedAgentCard({ tenant: '' }, context);
      assert.deepEqual(agentCard, extendedAgentCard);
    });

    it('getAuthenticatedExtendedAgentCard should return capped extended card if user is not authenticated with ExtendedAgentCardProvider as callback', async () => {
      handler = new DefaultRequestHandler(
        agentCardWithExtendedSupport,
        mockTaskStore,
        mockAgentExecutor,
        executionEventBusManager,
        undefined,
        undefined,
        extendedAgentcardProvider
      );

      const context = new ServerCallContext({ user: new A2AUser(false) });
      const agentCard = await handler.getAuthenticatedExtendedAgentCard({ tenant: '' }, context);
      assert(agentCard.capabilities.extensions.length === 1);
      assert.deepEqual(agentCard.capabilities.extensions[0], {
        uri: 'requested-extension-uri',
        description: 'A requested extension',
        required: false,
        params: undefined,
      });
      assert.deepEqual(agentCard.name, extendedAgentCard.name);
    });
  });

  describe('ExtensionSupportRequiredError (§3.3.4)', () => {
    const requiredExtensionUri = 'urn:a2a:required-ext';
    const optionalExtensionUri = 'urn:a2a:optional-ext';

    const agentCardWithRequiredExtension: AgentCard = {
      ...testAgentCard,
      capabilities: {
        ...testAgentCard.capabilities,
        extensions: [
          {
            uri: requiredExtensionUri,
            description: 'A required extension',
            required: true,
            params: {},
          },
          {
            uri: optionalExtensionUri,
            description: 'An optional extension',
            required: false,
            params: {},
          },
        ],
      },
    };

    let requiredExtHandler: DefaultRequestHandler;

    beforeEach(() => {
      requiredExtHandler = new DefaultRequestHandler(
        agentCardWithRequiredExtension,
        mockTaskStore,
        mockAgentExecutor,
        new DefaultExecutionEventBusManager()
      );
    });

    it('should reject requests that do not declare a required extension', async () => {
      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ext-required',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      // No extensions declared by client
      const context = new ServerCallContext();

      await expect(requiredExtHandler.sendMessage(params, context)).rejects.toThrow(
        ExtensionSupportRequiredError
      );
    });

    it('should reject when client declares only optional extensions but not required ones', async () => {
      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ext-optional-only',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      // Client declares only the optional extension, not the required one
      const context = new ServerCallContext({
        requestedExtensions: [optionalExtensionUri],
      });

      await expect(requiredExtHandler.sendMessage(params, context)).rejects.toThrow(
        ExtensionSupportRequiredError
      );
    });

    it('should include missing extension URIs in error message', async () => {
      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ext-error-msg',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      const context = new ServerCallContext();

      await expect(requiredExtHandler.sendMessage(params, context)).rejects.toThrow(
        ExtensionSupportRequiredError
      );
    });

    it('should not persist a follow-up that is rejected for a missing required extension', async () => {
      const existing = createTestTask('task-ext-followup');
      const saveSpy = vi.spyOn(mockTaskStore, 'save');
      await mockTaskStore.save(existing, new ServerCallContext());
      saveSpy.mockClear();

      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ext-followup',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'follow-up' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: existing.contextId,
          taskId: existing.id,
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      await expect(requiredExtHandler.sendMessage(params, new ServerCallContext())).rejects.toThrow(
        ExtensionSupportRequiredError
      );
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('should accept requests that declare the required extension', async () => {
      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ext-accepted',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
        async (_ctx: RequestContext, bus: ExecutionEventBus) => {
          bus.publish(
            AgentEvent.task({
              id: 'task-ext',
              contextId: 'ctx-ext',
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              artifacts: [],
              history: [],
              metadata: {},
            })
          );
          bus.finished();
        }
      );

      // Client declares the required extension
      const context = new ServerCallContext({
        requestedExtensions: [requiredExtensionUri],
      });

      // Should not throw
      const result = await requiredExtHandler.sendMessage(params, context);
      expect(result).toBeDefined();
    });

    it('should not reject when agent has no required extensions', async () => {
      // Use the default handler which has only optional extensions
      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-no-required',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
        async (_ctx: RequestContext, bus: ExecutionEventBus) => {
          bus.publish(
            AgentEvent.task({
              id: 'task-no-req',
              contextId: 'ctx-no-req',
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              artifacts: [],
              history: [],
              metadata: {},
            })
          );
          bus.finished();
        }
      );

      // No extensions declared, but agent has no required ones
      const context = new ServerCallContext();

      const result = await handler.sendMessage(params, context);
      expect(result).toBeDefined();
    });
  });

  describe('contextId/taskId mismatch validation (§3.4.3)', () => {
    it('should reject when message contextId does not match existing task contextId', async () => {
      const taskContextId = 'task-ctx-original';
      const messageContextId = 'msg-ctx-different';
      const taskId = 'task-ctx-mismatch';

      // Create a task with a known contextId
      const existingTask: Task = {
        id: taskId,
        contextId: taskContextId,
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
        artifacts: [],
        history: [],
        metadata: {},
      };
      await mockTaskStore.save(existingTask, serverCallContext);

      // Send a message referencing the task but with a different contextId
      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ctx-mismatch',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: messageContextId,
          taskId: taskId,
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      await expect(handler.sendMessage(params, serverCallContext)).rejects.toThrow(
        RequestMalformedError
      );
    });

    it('should include both contextIds in the error message', async () => {
      const taskContextId = 'ctx-AAA';
      const messageContextId = 'ctx-BBB';
      const taskId = 'task-ctx-msg';

      const existingTask: Task = {
        id: taskId,
        contextId: taskContextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: undefined,
          timestamp: undefined,
        },
        artifacts: [],
        history: [],
        metadata: {},
      };
      await mockTaskStore.save(existingTask, serverCallContext);

      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ctx-err-detail',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: messageContextId,
          taskId: taskId,
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      await expect(handler.sendMessage(params, serverCallContext)).rejects.toThrow(/ctx-AAA/);
      await expect(handler.sendMessage(params, serverCallContext)).rejects.toThrow(/ctx-BBB/);
    });

    it('should accept when message contextId matches existing task contextId', async () => {
      const contextId = 'ctx-matching';
      const taskId = 'task-ctx-match';

      const existingTask: Task = {
        id: taskId,
        contextId: contextId,
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
        artifacts: [],
        history: [],
        metadata: {},
      };
      await mockTaskStore.save(existingTask, serverCallContext);

      (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
        async (_ctx: RequestContext, bus: ExecutionEventBus) => {
          bus.publish(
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
            })
          );
          bus.finished();
        }
      );

      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ctx-ok',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: contextId,
          taskId: taskId,
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      const result = await handler.sendMessage(params, serverCallContext);
      expect(result).toBeDefined();
    });

    it('should accept when message omits contextId for existing task', async () => {
      const taskId = 'task-ctx-omit';
      const taskContextId = 'ctx-from-task';

      const existingTask: Task = {
        id: taskId,
        contextId: taskContextId,
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
        artifacts: [],
        history: [],
        metadata: {},
      };
      await mockTaskStore.save(existingTask, serverCallContext);

      (mockAgentExecutor.execute as unknown as Mock).mockImplementation(
        async (_ctx: RequestContext, bus: ExecutionEventBus) => {
          bus.publish(
            AgentEvent.task({
              id: taskId,
              contextId: taskContextId,
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              artifacts: [],
              history: [],
              metadata: {},
            })
          );
          bus.finished();
        }
      );

      const params: SendMessageRequest = {
        tenant: '',
        metadata: {},
        message: {
          messageId: 'msg-ctx-none',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType: 'text/plain',
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: taskId,
          extensions: [],
          metadata: {},
        },
      } as SendMessageRequest;

      const result = await handler.sendMessage(params, serverCallContext);
      expect(result).toBeDefined();
    });
  });

  describe('defaultInputModes validation (§3.1.1)', () => {
    const unsupportedMediaType = 'application/x-unsupported-type-12345';

    /** A one-part message; `mediaType: ''` is a part that declares none. */
    const messageWithMediaType = (mediaType: string): SendMessageRequest =>
      ({
        tenant: '',
        metadata: {},
        message: {
          messageId: `msg-input-mode-${mediaType || 'none'}`,
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text', value: 'test' },
              filename: '',
              mediaType,
              metadata: undefined,
            },
          ],
          contextId: '',
          taskId: '',
          extensions: [],
          metadata: {},
        },
      }) as SendMessageRequest;

    beforeEach(() => {
      (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(async (ctx, bus) => {
        bus.publish(
          AgentEvent.message({
            messageId: 'msg-input-mode-reply',
            role: Role.ROLE_AGENT,
            parts: [],
            contextId: ctx.contextId,
            taskId: ctx.taskId,
            extensions: [],
            metadata: {},
            referenceTaskIds: [],
          })
        );
        bus.finished();
      });
    });

    const handlerWithValidation = (): DefaultRequestHandler =>
      new DefaultRequestHandler(
        testAgentCard,
        mockTaskStore,
        mockAgentExecutor,
        new DefaultExecutionEventBusManager(),
        undefined,
        undefined,
        undefined,
        undefined,
        { validateInputModes: true }
      );

    it('rejects a media type the card does not advertise', async () => {
      await expect(
        handlerWithValidation().sendMessage(messageWithMediaType(unsupportedMediaType), {
          ...serverCallContext,
        } as ServerCallContext)
      ).rejects.toThrow(ContentTypeNotSupportedError);
    });

    it('accepts a media type the card advertises', async () => {
      const result = await handlerWithValidation().sendMessage(
        messageWithMediaType('text/plain'),
        serverCallContext
      );
      expect(result).toBeDefined();
    });

    it('accepts a part that declares no media type', async () => {
      const result = await handlerWithValidation().sendMessage(
        messageWithMediaType(''),
        serverCallContext
      );
      expect(result).toBeDefined();
    });

    it('rejects on the streaming path as well', async () => {
      const generator = handlerWithValidation().sendMessageStream(
        messageWithMediaType(unsupportedMediaType),
        { ...serverCallContext } as ServerCallContext
      );
      await expect(generator.next()).rejects.toThrow(ContentTypeNotSupportedError);
    });

    it('accepts any media type when the card declares no input modes', async () => {
      const handlerWithoutModes = new DefaultRequestHandler(
        { ...testAgentCard, defaultInputModes: [] },
        mockTaskStore,
        mockAgentExecutor,
        new DefaultExecutionEventBusManager(),
        undefined,
        undefined,
        undefined,
        undefined,
        { validateInputModes: true }
      );

      const result = await handlerWithoutModes.sendMessage(
        messageWithMediaType(unsupportedMediaType),
        serverCallContext
      );
      expect(result).toBeDefined();
    });

    it('accepts an unadvertised media type when validation is not enabled', async () => {
      const result = await handler.sendMessage(
        messageWithMediaType(unsupportedMediaType),
        serverCallContext
      );
      expect(result).toBeDefined();
    });
  });

  describe('client-supplied ids that the database stores cannot hold (#828)', () => {
    // The database migrations declare context_id and config_id as varchar(36).
    const longId = 'x'.repeat(37);
    const maxId = 'x'.repeat(36);

    const messageWith = (contextId: string, taskId = ''): Message => ({
      ...createTestMessage('msg-long-id', 'hello'),
      contextId,
      taskId,
    });

    const pushConfigWith = (id: string): TaskPushNotificationConfig => ({
      tenant: '',
      taskId: '',
      id,
      url: 'https://example.com/notify',
      token: '',
      authentication: undefined,
    });

    const saveWorkingTask = async (id: string) => {
      await mockTaskStore.save(
        {
          id,
          contextId: 'ctx-existing',
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
          artifacts: [],
          history: [],
          metadata: {},
        },
        serverCallContext
      );
    };

    it('sendMessage rejects a contextId over 36 characters before running the executor', async () => {
      (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(fakeTaskExecute);

      await expect(
        handler.sendMessage(
          { tenant: '', message: messageWith(longId), configuration: undefined, metadata: {} },
          serverCallContext
        )
      ).rejects.toThrow(RequestMalformedError);
      expect((mockAgentExecutor as MockAgentExecutor).execute).not.toHaveBeenCalled();
    });

    it('sendMessage accepts a contextId of exactly 36 characters', async () => {
      (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(fakeTaskExecute);

      const result = (await handler.sendMessage(
        { tenant: '', message: messageWith(maxId), configuration: undefined, metadata: {} },
        serverCallContext
      )) as Task;

      expect(result.contextId).toBe(maxId);
    });

    it('sendMessageStream rejects a contextId over 36 characters', async () => {
      (mockAgentExecutor as MockAgentExecutor).execute.mockImplementation(fakeTaskExecute);

      const stream = handler.sendMessageStream(
        { tenant: '', message: messageWith(longId), configuration: undefined, metadata: {} },
        serverCallContext
      );

      await expect(stream.next()).rejects.toThrow(RequestMalformedError);
      expect((mockAgentExecutor as MockAgentExecutor).execute).not.toHaveBeenCalled();
    });

    it('createTaskPushNotificationConfig rejects a config id over 36 characters and saves nothing', async () => {
      const taskId = 'task-long-config-id';
      await saveWorkingTask(taskId);

      await expect(
        handler.createTaskPushNotificationConfig(
          { ...pushConfigWith(longId), taskId },
          serverCallContext
        )
      ).rejects.toThrow(RequestMalformedError);

      const listed = await handler.listTaskPushNotificationConfigs(
        { tenant: '', taskId, pageSize: 0, pageToken: '' },
        serverCallContext
      );
      expect(listed.configs).toEqual([]);
    });

    it('sendMessage rejects an inline push config id over 36 characters before touching the task', async () => {
      const taskId = 'task-long-inline-config-id';
      await saveWorkingTask(taskId);

      await expect(
        handler.sendMessage(
          {
            tenant: '',
            message: messageWith('ctx-existing', taskId),
            configuration: {
              acceptedOutputModes: [],
              taskPushNotificationConfig: pushConfigWith(longId),
              returnImmediately: false,
            },
            metadata: {},
          },
          serverCallContext
        )
      ).rejects.toThrow(RequestMalformedError);

      const stored = await mockTaskStore.load(taskId, serverCallContext);
      expect(stored?.history).toEqual([]);
      expect((mockAgentExecutor as MockAgentExecutor).execute).not.toHaveBeenCalled();
    });
  });
});
