import {
  A2AError,
  ContentTypeNotSupportedError,
  ExtendedAgentCardNotConfiguredError,
  ExtensionSupportRequiredError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotCancelableError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from '../../errors/index.js';

import {
  Message,
  AgentCard,
  Task,
  TaskState,
  TaskStatusUpdateEvent,
  TaskMessageUpdateEvent,
  Role,
  TaskPushNotificationConfig,
  SendMessageRequest,
  GetTaskRequest,
  CancelTaskRequest,
  GetExtendedAgentCardRequest,
  GetTaskPushNotificationConfigRequest,
  ListTaskPushNotificationConfigsRequest,
  DeleteTaskPushNotificationConfigRequest,
  SubscribeToTaskRequest,
  ListTasksRequest,
  ListTasksResponse,
  ListTaskPushNotificationConfigsResponse,
  StreamResponse,
} from '../../index.js';
import { AgentExecutor } from '../agent_execution/agent_executor.js';
import { RequestContext } from '../agent_execution/request_context.js';
import {
  ExecutionEventBusManager,
  DefaultExecutionEventBusManager,
} from '../events/execution_event_bus_manager.js';
import {
  AgentExecutionEvent,
  AgentEvent,
  assertUnreachableEvent,
  ExecutionEventBus,
} from '../events/execution_event_bus.js';
import { ResultManager, advanceGeneration, withTaskWriteLock } from '../result_manager.js';
import { TaskStore } from '../store.js';
import { A2ARequestHandler } from './a2a_request_handler.js';
import {
  InMemoryPushNotificationStore,
  PushNotificationStore,
} from '../push_notification/push_notification_store.js';
import { PushNotificationSender } from '../push_notification/push_notification_sender.js';
import { DefaultPushNotificationSender } from '../push_notification/default_push_notification_sender.js';
import { ServerCallContext } from '../context.js';
import { DEFAULT_PAGE_SIZE } from '../../constants.js';
import { acceptsMessageUpdates } from '../../version_utils.js';
import {
  isStreamStopEvent,
  applyHistoryLengthSemantics,
  INTERRUPTED_STATE_LIST,
  TERMINAL_STATE_LIST,
  VALID_TASK_STATE_LIST,
  isTask,
  StreamPattern,
} from '../utils.js';
import { AgentCardSignatureGenerator } from '../../signature.js';
import { extractErrorMessage } from '../../errors/index.js';
import { SequentialPluginManager } from '../../plugins/manager.js';
import type { A2APlugin, PluginManager } from '../../plugins/types.js';
import { applyServerPlugins } from './server_plugin_hooks.js';
import {
  DrainItem,
  DrainMembership,
  DrainRegistry,
  toClonedStreamResponse,
} from './bus_persistence_drain.js';
import { StreamDeliveryBuffer } from './stream_delivery_buffer.js';
import { withExecutionPlugins } from '../agent_execution/plugin_agent_executor.js';

export interface DefaultRequestHandlerOptions {
  /**
   * Task states that keep the execution event bus alive after the agent
   * executor returns. Defaults to INPUT_REQUIRED and AUTH_REQUIRED.
   * To add another keep-alive state while preserving those defaults, include
   * both default states and the additional state. Any custom value overrides
   * the default list.
   *
   * This option decides the fate of the bus from the last state observed on
   * it, which only works for a bus that delivers its events before the
   * executor returns. A bus that defers delivery should instead implement
   * {@link ExecutionEventBusManager.settleByTaskId} and take ownership of the
   * bus from there; this option then applies only to the calls that manager
   * declines.
   */
  keepBusAliveStates?: TaskState[];

  /**
   * Reject an incoming message part whose declared media type is not among
   * the card's `defaultInputModes`, per §3.1.1. Defaults to `false`, since
   * a card may advertise informal modes (`text`) while clients send real
   * media types (`text/plain`), and enforcing that mismatch would refuse
   * traffic an existing agent accepts today.
   */
  validateInputModes?: boolean;

  /**
   * Plugins whose server hooks run around every request handled by this
   * handler, and whose execution hooks run around every agent execution, in
   * the given order. See `@a2a-js/sdk/plugins`.
   */
  plugins?: A2APlugin[];
}

// The database stores declare context_id and config_id as varchar(36). Ids the
// client chooses are checked against it here, so every store accepts the same ids.
const MAX_CLIENT_ID_LENGTH = 36;

/**
 * Default implementation of the A2A request handler.
 *
 * Multi-tenant deployments: the transport layer extracts the tenant from
 * its protocol-specific source (REST path prefix, JSON-RPC `params.tenant`,
 * gRPC `tenant` field) and propagates it via `ServerCallContext.tenant`.
 * The built-in `InMemoryTaskStore`, `InMemoryPushNotificationStore` and
 * `DefaultExecutionEventBusManager` scope data by `tenant` to provide isolation.
 */
export class DefaultRequestHandler implements A2ARequestHandler {
  private readonly agentCard: AgentCard;
  private readonly taskStore: TaskStore;
  private readonly agentExecutor: AgentExecutor;
  private readonly eventBusManager: ExecutionEventBusManager;
  private readonly pushNotificationStore?: PushNotificationStore;
  private readonly pushNotificationSender?: PushNotificationSender;
  private readonly extendedAgentCardProvider?: AgentCard | ExtendedAgentCardProvider;
  private readonly agentCardSignatureGenerator?: AgentCardSignatureGenerator;
  private readonly keepBusAliveStates: Set<TaskState>;
  private readonly validateInputModes: boolean;
  private readonly plugins: PluginManager;
  private readonly drains: DrainRegistry;
  private readonly busWatchers = new WeakMap<ExecutionEventBus, Set<BusWatcher>>();
  // Executions still running on each bus. A bus kept alive for an interrupted
  // task (INPUT_REQUIRED / AUTH_REQUIRED) has none.
  private readonly activeExecutions = new WeakMap<ExecutionEventBus, ActiveBusExecution>();

  constructor(
    agentCard: AgentCard,
    taskStore: TaskStore,
    agentExecutor: AgentExecutor,
    eventBusManager: ExecutionEventBusManager = new DefaultExecutionEventBusManager(),
    pushNotificationStore?: PushNotificationStore,
    pushNotificationSender?: PushNotificationSender,
    extendedAgentCardProvider?: AgentCard | ExtendedAgentCardProvider,
    agentCardSignatureGenerator?: AgentCardSignatureGenerator,
    options: DefaultRequestHandlerOptions = {}
  ) {
    this.plugins = new SequentialPluginManager(...(options.plugins ?? []));
    this.agentCard = agentCard;
    this.taskStore = taskStore;
    this.agentExecutor = withExecutionPlugins(agentExecutor, this.plugins);
    this.eventBusManager = eventBusManager;
    this.extendedAgentCardProvider = extendedAgentCardProvider;
    this.agentCardSignatureGenerator = agentCardSignatureGenerator;
    this.keepBusAliveStates = new Set(options.keepBusAliveStates ?? INTERRUPTED_STATE_LIST);
    this.validateInputModes = options.validateInputModes ?? false;

    if (agentCard.capabilities?.pushNotifications) {
      this.pushNotificationStore = pushNotificationStore || new InMemoryPushNotificationStore();
      this.pushNotificationSender =
        pushNotificationSender ||
        new DefaultPushNotificationSender(this.pushNotificationStore, { plugins: options.plugins });
    }
    this.drains = new DrainRegistry({
      taskStore,
      plugins: this.plugins,
      sendPushNotification: this.pushNotificationSender
        ? (pushContext, streamResponse, taskSnapshot) =>
            this._sendPushNotificationIfNeeded(pushContext, streamResponse, taskSnapshot)
        : undefined,
      onSaved: (eventBus, published, item) =>
        this._reportSaved(eventBus, published, item.stampedEvent, item.currentTask),
      onMessageUpdate: (eventBus, update) => this._reportMessageUpdate(eventBus, update),
      onDrainEnded: (eventBus) => {
        for (const watcher of [...(this.busWatchers.get(eventBus) ?? [])]) {
          watcher.onDrainEnded();
        }
      },
    });

    applyServerPlugins(this, this.plugins, agentCard);
  }

  async getAgentCard(): Promise<AgentCard> {
    if (this.agentCardSignatureGenerator) {
      return this.agentCardSignatureGenerator(this.agentCard);
    }
    return this.agentCard;
  }

  async getAuthenticatedExtendedAgentCard(
    _params: GetExtendedAgentCardRequest,
    context: ServerCallContext
  ): Promise<AgentCard> {
    if (!this.agentCard.capabilities?.extendedAgentCard) {
      throw new UnsupportedOperationError('Agent does not support authenticated extended card.');
    }
    if (!this.extendedAgentCardProvider) {
      throw new ExtendedAgentCardNotConfiguredError();
    }
    let agentCard: AgentCard;
    if (typeof this.extendedAgentCardProvider === 'function') {
      agentCard = await this.extendedAgentCardProvider(context);
    } else if (context.user?.isAuthenticated) {
      agentCard = this.extendedAgentCardProvider;
    } else {
      agentCard = this.agentCard;
    }

    if (this.agentCardSignatureGenerator) {
      return this.agentCardSignatureGenerator(agentCard);
    }
    return agentCard;
  }

  private _validateInputModes(message: Message, agentCard: AgentCard): void {
    const supportedModes = agentCard.defaultInputModes ?? [];
    if (!this.validateInputModes || supportedModes.length === 0) {
      return;
    }
    for (const part of message.parts ?? []) {
      if (part.mediaType && !supportedModes.includes(part.mediaType)) {
        throw new ContentTypeNotSupportedError(
          `Media type '${part.mediaType}' is not supported. ` +
            `Supported media types: ${supportedModes.join(', ')}.`
        );
      }
    }
  }

  private async _createRequestContext(
    request: SendMessageRequest,
    context: ServerCallContext
  ): Promise<RequestContext> {
    const incomingMessage = request.message;
    if (!incomingMessage) {
      throw new RequestMalformedError('request.message is required.');
    }
    this._requireStorableId(incomingMessage.contextId, 'message.contextId');
    if (this.agentCard.capabilities?.pushNotifications) {
      this._requireStorableId(
        request.configuration?.taskPushNotificationConfig?.id,
        'taskPushNotificationConfig.id'
      );
    }
    let task: Task | undefined;
    let referenceTasks: Task[] | undefined;

    const agentCard = await this.getAgentCard();
    this._validateInputModes(incomingMessage, agentCard);
    const agentExtensions = agentCard.capabilities?.extensions ?? [];

    // The client MUST declare support for every required extension.
    const requestedSet = new Set(context.requestedExtensions ?? []);
    const missingRequired = agentExtensions
      .filter((ext) => ext.required && !requestedSet.has(ext.uri))
      .map((ext) => ext.uri);

    if (missingRequired.length > 0) {
      throw new ExtensionSupportRequiredError(
        `Client must declare support for required extensions: ${missingRequired.join(', ')}`
      );
    }

    if (incomingMessage.taskId) {
      const followUpTaskId = incomingMessage.taskId;
      this._requireValidTaskId(followUpTaskId);
      // Under the task write lock, so the appended message's generation can't
      // collide with one assigned by a drain still running on this task.
      task = await withTaskWriteLock(context, followUpTaskId, async () => {
        const loaded = await this.taskStore.load(followUpTaskId, context);
        if (!loaded) {
          throw new TaskNotFoundError(`Task not found: ${followUpTaskId}`);
        }
        if (
          loaded.status?.state !== undefined &&
          TERMINAL_STATE_LIST.includes(loaded.status.state)
        ) {
          // UnsupportedOperationError is what the TCK expects for terminal tasks.
          throw new UnsupportedOperationError(
            `Task ${loaded.id} is in a terminal state (${loaded.status!.state}) and cannot be modified.`
          );
        }
        if (
          incomingMessage.contextId &&
          loaded.contextId &&
          incomingMessage.contextId !== loaded.contextId
        ) {
          throw new RequestMalformedError(
            `contextId mismatch: message contextId '${incomingMessage.contextId}' ` +
              `does not match task '${loaded.id}' contextId '${loaded.contextId}'`
          );
        }
        loaded.history = [...(loaded.history || []), incomingMessage];
        const generation = advanceGeneration(loaded);
        loaded.timeline = [
          ...(loaded.timeline ?? []),
          { entry: { $case: 'message', value: structuredClone(incomingMessage) }, generation },
        ];
        await this.taskStore.save(loaded, context);
        // Still under the lock, so it goes out before any event saved after it.
        this._deliverMessageUpdate(
          {
            taskId: loaded.id,
            contextId: loaded.contextId,
            message: structuredClone(incomingMessage),
            metadata: undefined,
            generation,
          },
          loaded,
          context
        );
        return loaded;
      });
      if (this.plugins.hasTaskHooks) {
        const state = task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
        await this.plugins.onTaskEvent({
          taskId: task.id,
          fromState: state,
          toState: state,
          task,
          context,
        });
      }
    }
    const taskId = incomingMessage.taskId || crypto.randomUUID();
    const referenceTaskIds =
      (incomingMessage as Message & { referenceTaskIds?: string[] }).referenceTaskIds || [];

    if (referenceTaskIds.length > 0) {
      referenceTasks = [];
      for (const refId of referenceTaskIds) {
        const refTask = await this.taskStore.load(refId, context);
        if (refTask) {
          referenceTasks.push(refTask);
        } else {
          console.warn(`Reference task ${refId} not found.`);
        }
      }
    }
    const contextId = incomingMessage.contextId || task?.contextId || crypto.randomUUID();

    // Narrow the client-requested set to extensions the agent actually
    // exposes. Mutate in place — the transport layer holds a reference
    // to this context and reads `activatedExtensions` off it after
    // dispatch to populate the response `A2A-Extensions` header.
    if (context.requestedExtensions) {
      const exposedExtensions = new Set(agentExtensions.map((ext) => ext.uri));
      context.setRequestedExtensions(
        context.requestedExtensions.filter((extension) => exposedExtensions.has(extension))
      );
    }

    const messageForContext = {
      ...incomingMessage,
      contextId,
      taskId,
    };
    // Rebuild the request with the enriched message so downstream
    // consumers see the resolved task/context IDs on `userMessage`.
    const resolvedRequest: SendMessageRequest = {
      ...request,
      message: messageForContext,
    };
    return new RequestContext(resolvedRequest, taskId, contextId, context, task, referenceTasks);
  }

  /**
   * Counts the executions running on `eventBus` and remembers the latest task
   * state they published. Returns the release callback: the bus is settled
   * once the last execution returns, or as soon as one ends the task, so an
   * execution that returns early can't close a bus a later turn still uses.
   */
  private _attachExecutionTracker(
    taskId: string,
    eventBus: ExecutionEventBus,
    context: ServerCallContext,
    onTaskEvent?: (task: Task) => void
  ): () => void {
    let executionState = this.activeExecutions.get(eventBus);
    if (!executionState) {
      executionState = { inFlightCount: 0, latestState: undefined, settled: false };
      this.activeExecutions.set(eventBus, executionState);
    }
    executionState.inFlightCount += 1;

    const listener = (event: AgentExecutionEvent): void => {
      if (event.kind === 'task') {
        onTaskEvent?.(event.data);
      }
      const state =
        event.kind === 'task' || event.kind === 'statusUpdate'
          ? event.data.status?.state
          : undefined;
      // A terminal task is immutable, so a later state from another execution doesn't count.
      const latestIsTerminal =
        executionState.latestState !== undefined &&
        TERMINAL_STATE_LIST.includes(executionState.latestState);
      if (state !== undefined && !latestIsTerminal) {
        executionState.latestState = state;
      }
    };
    eventBus.on('event', listener);

    return () => {
      eventBus.off('event', listener);
      executionState.inFlightCount -= 1;
      const isTerminalState =
        executionState.latestState !== undefined &&
        TERMINAL_STATE_LIST.includes(executionState.latestState);
      const shouldSettle =
        !executionState.settled && (executionState.inFlightCount === 0 || isTerminalState);
      if (isTerminalState) {
        executionState.settled = true;
      }
      if (executionState.inFlightCount === 0) {
        this.activeExecutions.delete(eventBus);
      }
      if (shouldSettle) {
        this._settleBus(taskId, eventBus, executionState.latestState, context);
      }
    };
  }

  /**
   * Calls `execute` so that a synchronous throw, or a return value that is not
   * a promise, becomes a settled promise and reaches the callers' error and
   * bus-release paths.
   */
  private _startExecution(
    requestContext: RequestContext,
    eventBus: ExecutionEventBus
  ): Promise<void> {
    return new Promise<void>((resolve) =>
      resolve(this.agentExecutor.execute(requestContext, eventBus))
    );
  }

  /**
   * Runs the executor for a blocking `sendMessage` call and ties the
   * event bus lifecycle to the executor's settlement. On rejection,
   * publishes a synthetic Task + statusUpdate(FAILED) so the consumer's
   * event loop terminates with a usable final result and any concurrent
   * resubscribers see the failure on the same wire.
   */
  private _runExecutor(
    taskId: string,
    eventBus: ExecutionEventBus,
    requestContext: RequestContext,
    finalMessageForAgent: Message
  ): void {
    // Track the last task state on the bus directly: the consumer loop
    // that drains into `ResultManager` runs in a separate microtask, so
    // by the time `.finally()` runs the ResultManager's view may lag.
    const releaseExecution = this._attachExecutionTracker(taskId, eventBus, requestContext.context);
    this._startExecution(requestContext, eventBus)
      .catch((err: unknown) => {
        // Promises can reject with any value, so coerce defensively
        // before reading `.message`.
        const errorMessage = extractErrorMessage(err);
        console.error(`Agent execution failed for message ${finalMessageForAgent.messageId}:`, err);
        // The synthetic Task id MUST be `requestContext.taskId` — the
        // id the bus is registered under and the id we hand back to
        // the client. A fresh uuid would make the returned Task
        // unreachable via `getTask`.
        const errorTask: Task = {
          id: requestContext.taskId,
          contextId: finalMessageForAgent.contextId!,
          status: {
            state: TaskState.TASK_STATE_FAILED,
            message: {
              role: Role.ROLE_AGENT,
              messageId: crypto.randomUUID(),
              taskId: requestContext.taskId,
              contextId: finalMessageForAgent.contextId!,
              parts: [
                {
                  content: { $case: 'text', value: `Agent execution error: ${errorMessage}` },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: {},
                },
              ],
              metadata: {},
              extensions: [],
              referenceTaskIds: [],
            },
            timestamp: new Date().toISOString(),
          },
          artifacts: [],
          history: requestContext.task?.history ? [...requestContext.task.history] : [],
          metadata: {},
        };
        if (
          finalMessageForAgent &&
          !errorTask.history?.find((m) => m.messageId === finalMessageForAgent.messageId)
        ) {
          errorTask.history?.push(finalMessageForAgent);
        }
        eventBus.publish(AgentEvent.task(errorTask));
        eventBus.publish(
          AgentEvent.statusUpdate({
            taskId: errorTask.id,
            contextId: errorTask.contextId,
            status: errorTask.status,
            metadata: {},
          })
        );
      })
      .finally(releaseExecution);
  }

  /**
   * Settles the event bus once the last execution on it returns. Terminal states
   * (and the bare-Message stream pattern) close the bus immediately;
   * states configured in `keepBusAliveStates` keep it alive so follow-up
   * sends and resubscribers can still attach.
   *
   * A bus manager implementing
   * {@link ExecutionEventBusManager.settleByTaskId} is offered the decision
   * first and takes ownership of the bus by returning `true`, in which case we
   * do nothing further. That seam exists for buses whose delivery is deferred,
   * where `lastState` is still `undefined` when the executor returns and no
   * state-based policy can work. A manager that declines — or has no opinion
   * on this particular task — returns `false`, and the policy below applies as
   * usual.
   */
  private _settleBus(
    taskId: string,
    eventBus: ExecutionEventBus,
    lastState: TaskState | undefined,
    context: ServerCallContext
  ): void {
    if (this.eventBusManager.settleByTaskId?.(taskId, eventBus, lastState, context)) {
      return;
    }
    if (lastState !== undefined && this.keepBusAliveStates.has(lastState)) {
      return;
    }
    eventBus.finished();
    this.eventBusManager.cleanupByTaskId(taskId, context);
  }

  /**
   * Streaming variant of {@link _runExecutor}. If the executor threw
   * before publishing any Task event, synthesizes both the Task and a
   * statusUpdate(FAILED) so the SSE consumer sees a well-formed
   * task-lifecycle stream that terminates in FAILED. If a Task was
   * already published, only the statusUpdate is synthesized to avoid
   * violating the task-lifecycle ordering.
   */
  private _runStreamExecutor(
    taskId: string,
    eventBus: ExecutionEventBus,
    requestContext: RequestContext
  ): void {
    const finalMessageForAgent = requestContext.userMessage;
    let latestTask: Task | undefined;
    const releaseExecution = this._attachExecutionTracker(
      taskId,
      eventBus,
      requestContext.context,
      (task) => {
        latestTask = task;
      }
    );
    this._startExecution(requestContext, eventBus)
      .catch((err: unknown) => {
        const errorMessage = extractErrorMessage(err);
        console.error(
          `Agent execution failed for stream message ${finalMessageForAgent.messageId}:`,
          err
        );

        const errorTaskId = latestTask?.id ?? requestContext.taskId;
        const errorContextId = latestTask?.contextId ?? finalMessageForAgent.contextId!;

        // If no Task event has been published yet, synthesize one
        // first so the SSE consumer's stream pattern transitions into
        // TASK_LIFECYCLE before the statusUpdate(FAILED) lands.
        // Otherwise the executor would silently close an empty stream
        // and the client would have no signal that the request failed.
        if (!latestTask) {
          const errorTask: Task = {
            id: requestContext.taskId,
            contextId: finalMessageForAgent.contextId!,
            status: {
              state: TaskState.TASK_STATE_FAILED,
              message: {
                role: Role.ROLE_AGENT,
                messageId: crypto.randomUUID(),
                taskId: requestContext.taskId,
                contextId: finalMessageForAgent.contextId!,
                parts: [
                  {
                    content: { $case: 'text', value: `Agent execution error: ${errorMessage}` },
                    mediaType: 'text/plain',
                    filename: '',
                    metadata: {},
                  },
                ],
                metadata: {},
                extensions: [],
                referenceTaskIds: [],
              },
              timestamp: new Date().toISOString(),
            },
            artifacts: [],
            history: requestContext.task?.history ? [...requestContext.task.history] : [],
            metadata: {},
          };
          if (
            finalMessageForAgent &&
            !errorTask.history?.find((m) => m.messageId === finalMessageForAgent.messageId)
          ) {
            errorTask.history?.push(finalMessageForAgent);
          }
          eventBus.publish(AgentEvent.task(errorTask));
        }

        const errorTaskStatus: TaskStatusUpdateEvent = {
          taskId: errorTaskId,
          contextId: errorContextId,
          status: {
            state: TaskState.TASK_STATE_FAILED,
            message: {
              role: Role.ROLE_AGENT,
              messageId: crypto.randomUUID(),
              taskId: errorTaskId,
              contextId: errorContextId,
              parts: [
                {
                  content: { $case: 'text', value: `Agent execution error: ${errorMessage}` },
                  mediaType: 'text/plain',
                  filename: '',
                  metadata: {},
                },
              ],
              metadata: {},
              extensions: [],
              referenceTaskIds: [],
            },
            timestamp: new Date().toISOString(),
          },
          metadata: {},
        };
        eventBus.publish(AgentEvent.statusUpdate(errorTaskStatus));
      })
      .finally(releaseExecution);
  }

  async sendMessage(
    params: SendMessageRequest,
    context: ServerCallContext
  ): Promise<Message | Task> {
    const incomingMessage = params.message;
    if (!incomingMessage?.messageId) {
      throw new RequestMalformedError('message.messageId is required.');
    }
    this._validateTimelineLength(params.configuration?.timelineLength);

    // Default to blocking behavior if 'returnImmediately' is not explicitly true.
    const isBlocking = params.configuration?.returnImmediately !== true;
    const requestContext = await this._createRequestContext(params, context);
    const taskId = requestContext.taskId;
    const finalMessageForAgent = requestContext.userMessage;

    if (
      params.configuration?.taskPushNotificationConfig &&
      this.agentCard.capabilities?.pushNotifications
    ) {
      const pushConfig = structuredClone(params.configuration.taskPushNotificationConfig);
      pushConfig.taskId = taskId;
      await this.pushNotificationStore?.save(taskId, context, pushConfig);
    }

    const eventBus = this.eventBusManager.createOrGetByTaskId(taskId, context);
    const historyLengthConfig = params.configuration ?? {};
    // Unary calls push the full Task; only streams trim pushes like their responses.
    const membership = this.drains.join(eventBus, taskId, {
      callContext: context,
      userMessage: incomingMessage,
    });
    this._rejectIfJoinedAfterTerminal(membership, taskId);

    // Blocking calls wait for a Message, a terminal or interrupted state, or the
    // end of the drain (§3.2.2); non-blocking calls take the first result.
    return new Promise<Message | Task>((resolve, reject) => {
      let latestResult: Message | Task | undefined;
      let settled = false;
      const settle = (outcome: () => void): void => {
        settled = true;
        membership.leave();
        outcome();
      };
      const resolveWith = (result: Message | Task): void => {
        if (isTask(result)) {
          applyHistoryLengthSemantics(result, historyLengthConfig);
        }
        settle(() => resolve(result));
      };

      membership.listen({
        onEvent: (item: DrainItem) => {
          if (settled) {
            return;
          }
          const event = item.stampedEvent;
          if (event.kind === 'message') {
            resolveWith(structuredClone(event.data));
            return;
          }
          if (!item.currentTask) {
            return;
          }
          latestResult = structuredClone(item.currentTask);
          const state = event.kind === 'statusUpdate' ? event.data.status?.state : undefined;
          const endsWait =
            !isBlocking ||
            (state !== undefined &&
              (TERMINAL_STATE_LIST.includes(state) || INTERRUPTED_STATE_LIST.includes(state)));
          if (endsWait) {
            resolveWith(latestResult);
          }
        },
        onError: (processingError: unknown) => {
          if (!settled) {
            settle(() => reject(processingError));
          }
        },
        onFinish: () => {
          if (settled) {
            return;
          }
          if (isBlocking && latestResult) {
            resolveWith(latestResult);
            return;
          }
          settle(() =>
            reject(
              isBlocking
                ? new A2AError(
                    'Agent execution finished without a result, and no task context found.'
                  )
                : new RequestMalformedError(
                    'Execution finished before a message or task was produced.'
                  )
            )
          );
        },
      });
      this._runExecutor(taskId, eventBus, requestContext, finalMessageForAgent);
    });
  }

  async *sendMessageStream(
    params: SendMessageRequest,
    context: ServerCallContext
  ): AsyncGenerator<StreamResponse, void, undefined> {
    if (!this.agentCard.capabilities?.streaming) {
      throw new UnsupportedOperationError('Streaming is not supported.');
    }

    const incomingMessage = params.message;
    if (!incomingMessage?.messageId) {
      throw new RequestMalformedError('message.messageId is required for streaming.');
    }
    this._validateTimelineLength(params.configuration?.timelineLength);

    const requestContext = await this._createRequestContext(params, context);
    const taskId = requestContext.taskId;

    const eventBus = this.eventBusManager.createOrGetByTaskId(taskId, context);

    if (
      params.configuration?.taskPushNotificationConfig &&
      this.agentCard.capabilities?.pushNotifications
    ) {
      const pushConfig = structuredClone(params.configuration.taskPushNotificationConfig);
      pushConfig.taskId = taskId;
      await this.pushNotificationStore?.save(taskId, context, pushConfig);
    }

    // The buffer decouples the drain from the caller's iterator, so early
    // closure (`break` / `return()`) or paused reads never stall persistence.
    const deliveryBuffer = new StreamDeliveryBuffer<StreamResponse>();
    const membership = this.drains.join(eventBus, taskId, {
      callContext: context,
      userMessage: incomingMessage,
      pushConfig: params.configuration,
    });
    this._rejectIfJoinedAfterTerminal(membership, taskId);
    const closeStream = (): void => {
      deliveryBuffer.finish();
      membership.leave();
    };

    let streamPattern = StreamPattern.UNDETERMINED;
    membership.listen({
      onEvent: (item: DrainItem) => {
        try {
          streamPattern = this._advanceStreamPattern(item.stampedEvent, streamPattern);
        } catch (patternError) {
          deliveryBuffer.pushError(patternError);
          closeStream();
          return;
        }
        const streamResponse = toClonedStreamResponse(item);
        if (streamResponse.payload?.$case === 'task') {
          applyHistoryLengthSemantics(streamResponse.payload.value, params.configuration ?? {});
        }
        deliveryBuffer.pushValue(streamResponse);
        if (isStreamStopEvent(item.stampedEvent)) {
          closeStream();
        }
      },
      onMessageUpdate: acceptsMessageUpdates(context.requestedVersion)
        ? (update: TaskMessageUpdateEvent) => {
            if (streamPattern === StreamPattern.TASK_LIFECYCLE) {
              deliveryBuffer.pushValue({ payload: { $case: 'messageUpdate', value: update } });
            }
          }
        : undefined,
      onError: (processingError: unknown) => {
        if (!deliveryBuffer.isConsumerClosed()) {
          deliveryBuffer.pushError(processingError);
        }
        closeStream();
      },
      onFinish: closeStream,
    });
    this._runStreamExecutor(taskId, eventBus, requestContext);

    try {
      for await (const streamResponse of deliveryBuffer.items()) {
        yield streamResponse;
      }
    } finally {
      deliveryBuffer.closeConsumer();
      membership.leave();
    }
  }

  /**
   * A follow-up whose message was added just before the previous turn
   * published a terminal status joins after that status. The drain stops
   * there, so this turn's events would never be saved: reject it as a
   * message to a terminal task, before its execution starts.
   */
  private _rejectIfJoinedAfterTerminal(membership: DrainMembership, taskId: string): void {
    if (membership.joinedAfterTerminal()) {
      membership.abandon();
      throw new UnsupportedOperationError(
        `Task ${taskId} is in a terminal state and cannot be modified.`
      );
    }
  }

  async getTask(params: GetTaskRequest, context: ServerCallContext): Promise<Task> {
    const taskId = params.id;
    this._requireValidTaskId(taskId);
    this._validateTimelineLength(params.timelineLength);
    const task = await this.taskStore.load(taskId, context);
    if (!task) {
      throw new TaskNotFoundError(`Task not found: ${params.id}`);
    }
    applyHistoryLengthSemantics(task, params);
    return task;
  }

  async listTasks(
    params: ListTasksRequest,
    context: ServerCallContext
  ): Promise<ListTasksResponse> {
    const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;

    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new RequestMalformedError('pageSize must be between 1 and 100');
    }

    // Validate the state filter against the real enum so an unrecognized
    // value — protobufjs' UNRECOGNIZED (-1) sentinel from JSON-RPC/REST
    // parsing, or a raw out-of-range number from gRPC decoding — surfaces
    // as RequestMalformedError instead of silently matching nothing.
    if (params.status !== undefined && !VALID_TASK_STATE_LIST.includes(params.status)) {
      throw new RequestMalformedError(`Invalid status filter: ${String(params.status)}`);
    }

    if (params.statusTimestampAfter && isNaN(Date.parse(params.statusTimestampAfter))) {
      throw new RequestMalformedError('statusTimestampAfter must be a valid ISO 8601 date string');
    }
    this._validateTimelineLength(params.timelineLength);

    const response = await this.taskStore.list({ ...params, pageSize }, context);
    for (const task of response.tasks) {
      applyHistoryLengthSemantics(task, params);
    }
    return response;
  }

  async cancelTask(params: CancelTaskRequest, context: ServerCallContext): Promise<Task> {
    const taskId = params.id;
    this._requireValidTaskId(taskId);
    const task = await this.taskStore.load(taskId, context);
    if (!task) {
      throw new TaskNotFoundError(`Task not found: ${params.id}`);
    }

    // Cancel is idempotent — a second cancel on a canceled task returns
    // the snapshot. Other terminal states are not cancelable.
    const currentState = task.status?.state;
    if (currentState === TaskState.TASK_STATE_CANCELED) {
      return task;
    }
    if (currentState !== undefined && TERMINAL_STATE_LIST.includes(currentState)) {
      throw new TaskNotCancelableError(`Task not cancelable: ${params.id}`);
    }

    let eventBus = this.eventBusManager.getByTaskId(taskId, context);
    if (eventBus && !this.drains.hasJoinableDrain(eventBus)) {
      // Nothing is draining the bus, so the task may have ended since the load
      // above (e.g. a concurrent cancel): don't signal the executor again.
      const refreshedTask = await this.taskStore.load(taskId, context);
      if (!refreshedTask) {
        throw new TaskNotFoundError(`Task not found: ${params.id}`);
      }
      const refreshedState = refreshedTask.status?.state;
      if (refreshedState === TaskState.TASK_STATE_CANCELED) {
        return refreshedTask;
      }
      if (refreshedState !== undefined && TERMINAL_STATE_LIST.includes(refreshedState)) {
        throw new TaskNotCancelableError(`Task not cancelable: ${params.id}`);
      }
      // The bus may have been settled during the load.
      eventBus = this.eventBusManager.getByTaskId(taskId, context);
    }
    if (eventBus) {
      // Join the bus's drain, or start one, so the CANCELED transition is saved
      // once and in order with the events before it.
      const membership = this.drains.join(eventBus, taskId, {
        callContext: context,
        isCancel: true,
      });
      let canceledByServer: boolean;
      try {
        canceledByServer = await this._requestExecutorCancel(task, eventBus);
      } catch (cancelError) {
        membership.leave();
        membership.abandon();
        throw cancelError;
      }
      if (!canceledByServer) {
        // A cancel the executor only flagged published nothing yet. It stays, to
        // save what the running execution publishes in response, but the drain
        // stops where it would have without it.
        membership.stopExtending();
      }
      await membership.wait();
      if (canceledByServer) {
        this._settleBus(taskId, eventBus, TaskState.TASK_STATE_CANCELED, context);
      }
    } else {
      // Mark the task as cancelled directly. We do not wait for the
      // executor to actually cancel processing. Routing through the
      // ResultManager — instead of mutating `task` and saving directly —
      // applies the per-(tenant, owner, taskId) write lock and the
      // terminal-state guard, so a concurrent status update (e.g.
      // COMPLETED published by a racing executor) cannot be clobbered by
      // the CANCELED write or vice versa.
      await new ResultManager(this.taskStore, context, this.plugins).processEvent(
        AgentEvent.statusUpdate(this._canceledStatusUpdate(task))
      );
    }

    const latestTask = await this.taskStore.load(taskId, context);
    if (!latestTask) {
      throw new A2AError(`Task ${params.id} not found after cancellation.`);
    }
    if (latestTask.status!.state != TaskState.TASK_STATE_CANCELED) {
      throw new TaskNotCancelableError(`Task not cancelable: ${params.id}`);
    }
    return latestTask;
  }

  /**
   * Asks the executor to cancel `task` on `eventBus`. An executor whose
   * `cancelTask` only flags the task for its running `execute()` loop
   * publishes nothing when no `execute()` is running, which is the case for
   * a bus kept alive for an interrupted (INPUT_REQUIRED / AUTH_REQUIRED)
   * task. Nobody would ever end the drain then, so publish the CANCELED
   * status here instead. Returns `true` if it did, in which case the caller
   * settles the bus once the drain has persisted it.
   */
  private async _requestExecutorCancel(task: Task, eventBus: ExecutionEventBus): Promise<boolean> {
    let terminalPublished = false;
    const listener = (event: AgentExecutionEvent): void => {
      const state =
        event.kind === 'statusUpdate'
          ? event.data.status?.state
          : event.kind === 'task'
            ? event.data.status?.state
            : undefined;
      if (state !== undefined && TERMINAL_STATE_LIST.includes(state)) {
        terminalPublished = true;
      }
    };
    eventBus.on('event', listener);
    try {
      await this.agentExecutor.cancelTask(task.id, eventBus);
    } finally {
      eventBus.off('event', listener);
    }
    if (terminalPublished || this.activeExecutions.has(eventBus)) {
      return false;
    }
    eventBus.publish(AgentEvent.statusUpdate(this._canceledStatusUpdate(task)));
    return true;
  }

  private _canceledStatusUpdate(task: Task): TaskStatusUpdateEvent {
    const cancelMessage: Message = {
      role: Role.ROLE_AGENT,
      messageId: crypto.randomUUID(),
      taskId: task.id,
      contextId: task.contextId,
      parts: [
        {
          content: { $case: 'text', value: 'Task cancellation requested by user.' },
          mediaType: 'text/plain',
          filename: '',
          metadata: {},
        },
      ],
      metadata: {},
      extensions: [],
      referenceTaskIds: [],
    };
    return {
      taskId: task.id,
      contextId: task.contextId,
      status: {
        state: TaskState.TASK_STATE_CANCELED,
        message: cancelMessage,
        timestamp: new Date().toISOString(),
      },
      metadata: {},
    };
  }

  async createTaskPushNotificationConfig(
    params: TaskPushNotificationConfig,
    context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    if (!this.agentCard.capabilities?.pushNotifications) {
      throw new PushNotificationNotSupportedError();
    }
    const taskId = params.taskId;
    this._requireValidTaskId(taskId);
    this._requireStorableId(params.id, 'id');
    const task = await this.taskStore.load(taskId, context);
    if (!task) {
      throw new TaskNotFoundError(`Task not found: ${taskId}`);
    }

    await this.pushNotificationStore?.save(taskId, context, params);
    return structuredClone(params);
  }

  async getTaskPushNotificationConfig(
    params: GetTaskPushNotificationConfigRequest,
    context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    if (!this.agentCard.capabilities?.pushNotifications) {
      throw new PushNotificationNotSupportedError();
    }
    const taskId = params.taskId;
    this._requireValidTaskId(taskId);
    const task = await this.taskStore.load(taskId, context);
    if (!task) {
      throw new TaskNotFoundError(`Task not found: ${taskId}`);
    }

    const configs = (await this.pushNotificationStore?.load(taskId, context)) || [];
    if (configs.length === 0) {
      // Semantic TaskNotFoundError (rather than a bare A2AError) so REST
      // maps this to 404 and JSON-RPC to -32001, matching Python's
      // behavior. A bare A2AError previously surfaced as 500 / -32603.
      throw new TaskNotFoundError(`Push notification config not found for task ${taskId}.`);
    }

    const config = configs.find((c) => c.id === params.id);

    if (!config) {
      throw new TaskNotFoundError(
        `Push notification config with id '${params.id}' not found for task ${taskId}.`
      );
    }
    return config;
  }

  async listTaskPushNotificationConfigs(
    params: ListTaskPushNotificationConfigsRequest,
    context: ServerCallContext
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    if (!this.agentCard.capabilities?.pushNotifications) {
      throw new PushNotificationNotSupportedError();
    }
    const taskId = params.taskId;
    this._requireValidTaskId(taskId);
    const task = await this.taskStore.load(taskId, context);
    if (!task) {
      throw new TaskNotFoundError(`Task not found: ${taskId}`);
    }

    return {
      configs: (await this.pushNotificationStore?.load(taskId, context)) || [],
      nextPageToken: '',
    };
  }

  async deleteTaskPushNotificationConfig(
    params: DeleteTaskPushNotificationConfigRequest,
    context: ServerCallContext
  ): Promise<void> {
    if (!this.agentCard.capabilities?.pushNotifications) {
      throw new PushNotificationNotSupportedError();
    }
    const taskId = params.taskId;
    this._requireValidTaskId(taskId);
    const task = await this.taskStore.load(taskId, context);
    if (!task) {
      throw new TaskNotFoundError(`Task not found: ${taskId}`);
    }
    await this.pushNotificationStore?.delete(taskId, context, params.id);
  }

  async *resubscribe(
    params: SubscribeToTaskRequest,
    context: ServerCallContext
  ): AsyncGenerator<StreamResponse, void, undefined> {
    if (!this.agentCard.capabilities?.streaming) {
      throw new UnsupportedOperationError('Streaming (and thus resubscription) is not supported.');
    }

    const taskId = params.id;
    this._requireValidTaskId(taskId);

    // Attach to the event bus BEFORE loading the task from the store so
    // we don't miss events published between the load and subscription.
    const eventBus = this.eventBusManager.getByTaskId(taskId, context);
    const deliveryBuffer = eventBus ? new StreamDeliveryBuffer<ResubscribeFrame>() : undefined;
    const detach =
      eventBus && deliveryBuffer
        ? this._watchBus(eventBus, taskId, deliveryBuffer, context)
        : undefined;

    try {
      const task = await this.taskStore.load(taskId, context);
      if (!task) {
        throw new TaskNotFoundError(`Task not found: ${taskId}`);
      }
      if (task.status?.state !== undefined && TERMINAL_STATE_LIST.includes(task.status.state)) {
        throw new UnsupportedOperationError(
          `Task ${taskId} is in a terminal state (${task.status.state}) and cannot be subscribed to.`
        );
      }

      // Read before yielding: a store that returns its own object may change it meanwhile.
      const snapshotGeneration = task.generation;
      // The first event MUST be a Task representing the current state at
      // the time of subscription.
      yield { payload: { $case: 'task', value: structuredClone(task) } };

      // No active event bus means no live executor to drain from — but
      // the snapshot above is still a valid response. Closing the stream
      // here (instead of throwing) lets clients reconnect to a
      // long-running task after server restart, executor pause, or an
      // INPUT_REQUIRED bus-sleep window.
      if (!deliveryBuffer) {
        return;
      }

      // Skip events the snapshot already reflects, and repeated generations
      // from unchanged Task echoes (§3.2.7). Only when the snapshot has a
      // generation: a store that drops it gives every event the same one.
      let lastEmittedGeneration = snapshotGeneration;
      for await (const frame of deliveryBuffer.items()) {
        if (frame.generation !== undefined && lastEmittedGeneration !== undefined) {
          if (frame.generation <= lastEmittedGeneration) {
            continue;
          }
          lastEmittedGeneration = frame.generation;
        }
        yield frame.response;
      }
    } finally {
      deliveryBuffer?.closeConsumer();
      detach?.();
    }
  }

  /**
   * Feeds a resubscriber's buffer from `eventBus` without saving anything.
   * While this handler's drain is saving the bus's events, each is delivered
   * once saved, with its server-assigned fields (`generation`, the merged
   * Task). Otherwise, and for events the drain didn't save (a failed save),
   * they are delivered as published, in publish order. Ends like an
   * `ExecutionEventQueue`: after a Message, a terminal or INPUT_REQUIRED
   * status, or when the bus finishes. A client message appended to the task
   * meanwhile is delivered as a `TaskMessageUpdateEvent` when the request is
   * at A2A 1.1 or later.
   */
  private _watchBus(
    eventBus: ExecutionEventBus,
    taskId: string,
    deliveryBuffer: StreamDeliveryBuffer<ResubscribeFrame>,
    context: ServerCallContext
  ): () => void {
    // Events the drain has yet to save, in publish order.
    const unsaved: AgentExecutionEvent[] = [];
    let busFinished = false;
    const deliver = (event: AgentExecutionEvent, frame: ResubscribeFrame | undefined): void => {
      if (frame) {
        deliveryBuffer.pushValue(frame);
      }
      if (isStreamStopEvent(event)) {
        deliveryBuffer.finish();
      }
    };
    const deliverUnsaved = (count: number): void => {
      for (const event of unsaved.splice(0, count)) {
        deliver(event, toResubscribeFrame(taskId, event));
      }
    };
    const endIfDrained = (): void => {
      if (this.drains.isDraining(eventBus)) {
        return;
      }
      deliverUnsaved(unsaved.length);
      if (busFinished) {
        deliveryBuffer.finish();
      }
    };

    const onPublished = (published: AgentExecutionEvent): void => {
      if (this.drains.isDraining(eventBus)) {
        unsaved.push(published);
      } else {
        deliver(published, toResubscribeFrame(taskId, published));
      }
    };
    // Wait for the drain to save what it already took off the bus.
    const onFinished = (): void => {
      busFinished = true;
      endIfDrained();
    };
    const watcher: BusWatcher = {
      onSaved: (published, stamped, currentTask) => {
        const position = unsaved.indexOf(published);
        if (position === -1) {
          return;
        }
        // The drain saves in publish order, so the events before this one weren't saved.
        deliverUnsaved(position);
        unsaved.shift();
        deliver(published, toResubscribeFrame(taskId, published, { stamped, currentTask }));
      },
      onMessageUpdate: acceptsMessageUpdates(context.requestedVersion)
        ? (update) => {
            deliveryBuffer.pushValue({
              response: { payload: { $case: 'messageUpdate', value: structuredClone(update) } },
              generation: update.generation,
            });
          }
        : undefined,
      onDrainEnded: endIfDrained,
    };

    let watchers = this.busWatchers.get(eventBus);
    if (!watchers) {
      watchers = new Set();
      this.busWatchers.set(eventBus, watchers);
    }
    watchers.add(watcher);
    eventBus.on('event', onPublished);
    eventBus.on('finished', onFinished);
    return () => {
      watchers.delete(watcher);
      eventBus.off('event', onPublished);
      eventBus.off('finished', onFinished);
    };
  }

  /**
   * Sends a client message just appended to an existing task as a
   * `TaskMessageUpdateEvent`: to the task's open streams negotiated at A2A 1.1
   * or later, and to its push configs. Call under the task write lock, right
   * after the save. Not sent when the agent card lists no 1.1 interface.
   */
  private _deliverMessageUpdate(
    update: TaskMessageUpdateEvent,
    task: Task,
    context: ServerCallContext
  ): void {
    if (!this._agentServesMessageUpdates()) {
      return;
    }
    const eventBus = this.eventBusManager.getByTaskId(update.taskId, context);
    this.drains.deliverMessageUpdate(eventBus, {
      update,
      task: this.pushNotificationSender ? structuredClone(task) : task,
      context,
    });
  }

  /** Whether the agent card lists an interface at A2A 1.1 or later. */
  private _agentServesMessageUpdates(): boolean {
    return (this.agentCard.supportedInterfaces ?? []).some((agentInterface) =>
      acceptsMessageUpdates(agentInterface.protocolVersion)
    );
  }

  /** Tells the bus's resubscribers that a client message was appended to the task. */
  private _reportMessageUpdate(eventBus: ExecutionEventBus, update: TaskMessageUpdateEvent): void {
    const watchers = this.busWatchers.get(eventBus);
    if (!watchers?.size) {
      return;
    }
    for (const watcher of [...watchers]) {
      watcher.onMessageUpdate?.(update);
    }
  }

  /** Tells the bus's resubscribers that the drain saved `published`. */
  private _reportSaved(
    eventBus: ExecutionEventBus,
    published: AgentExecutionEvent,
    stamped: AgentExecutionEvent,
    currentTask: Task | undefined
  ): void {
    const watchers = this.busWatchers.get(eventBus);
    if (!watchers?.size) {
      return;
    }
    for (const watcher of [...watchers]) {
      watcher.onSaved(published, stamped, currentTask);
    }
  }

  /**
   * Fire-and-forget push notification dispatch. Delivery must not block
   * the stream or response; errors are logged but do not propagate. The
   * sender silently skips stand-alone Messages that carry no task
   * association (no push config can be registered for them).
   */
  private async _sendPushNotificationIfNeeded(
    context: ServerCallContext,
    streamResponse: StreamResponse,
    task?: Task
  ): Promise<void> {
    if (this.agentCard.capabilities?.pushNotifications && this.pushNotificationSender) {
      this.pushNotificationSender.send(streamResponse, context, task).catch((error) => {
        console.error(`Failed to send push notification:`, error);
      });
    }
  }

  /**
   * Advances the stream pattern state based on the incoming event.
   * Returns the (possibly transitioned) pattern; throws on invalid
   * transitions.
   */
  private _advanceStreamPattern(
    event: AgentExecutionEvent,
    currentPattern: StreamPattern
  ): StreamPattern {
    switch (currentPattern) {
      case StreamPattern.UNDETERMINED:
        if (event.kind === 'message') return StreamPattern.MESSAGE_ONLY;
        if (event.kind === 'task') return StreamPattern.TASK_LIFECYCLE;
        throw new UnsupportedOperationError(
          `Received ${event.kind} before initial 'Message'/'Task' event.`
        );

      case StreamPattern.MESSAGE_ONLY:
        throw new UnsupportedOperationError(`Received ${event.kind} after message-only response.`);

      case StreamPattern.TASK_LIFECYCLE:
        if (event.kind !== 'statusUpdate' && event.kind !== 'artifactUpdate')
          throw new UnsupportedOperationError(
            `Stream ordering violation: received ${event.kind} in task lifecycle stream.`
          );
        return currentPattern;
    }
  }

  /**
   * A missing or whitespace-only task ID is malformed input: reject it
   * with `RequestMalformedError` (-32602 / HTTP 400) instead of letting
   * the task store surface `TaskNotFoundError` (-32001 / HTTP 404).
   */
  private _requireValidTaskId(taskId: string | undefined): void {
    if (!taskId || taskId.trim() === '') {
      throw new RequestMalformedError('Task ID is required');
    }
  }

  private _requireStorableId(id: string | undefined, field: string): void {
    if (id && id.length > MAX_CLIENT_ID_LENGTH) {
      throw new RequestMalformedError(
        `${field} must be at most ${MAX_CLIENT_ID_LENGTH} characters, got ${id.length}`
      );
    }
  }

  private _validateTimelineLength(timelineLength: number | undefined): void {
    if (timelineLength !== undefined && (!Number.isInteger(timelineLength) || timelineLength < 0)) {
      throw new RequestMalformedError('timelineLength must be a non-negative integer');
    }
  }
}

export type ExtendedAgentCardProvider = (context: ServerCallContext) => Promise<AgentCard>;

interface ActiveBusExecution {
  inFlightCount: number;
  latestState: TaskState | undefined;
  settled: boolean;
}

/** A resubscriber watching a bus that requests on this handler may be draining. */
interface BusWatcher {
  /** A request saved `published`; `stamped` is the saved event and `currentTask` the task after it. */
  onSaved(
    published: AgentExecutionEvent,
    stamped: AgentExecutionEvent,
    currentTask: Task | undefined
  ): void;
  /** A client message was appended to the task (A2A 1.1+). */
  onMessageUpdate?(update: TaskMessageUpdateEvent): void;
  /** A request stopped draining the bus. */
  onDrainEnded(): void;
}

interface ResubscribeFrame {
  response: StreamResponse;
  /** Server-assigned generation; unset for events delivered as published. */
  generation: number | undefined;
}

/**
 * Builds the frame a resubscriber gets for `published`, or `undefined` for
 * events it doesn't get: Messages, other tasks' events, and status or
 * artifact updates the store ignored. `saved` is set when a request on this
 * handler saved the event. An event delivered as published carries no
 * server-assigned fields, since only the server sets them (§3.2.7).
 */
function toResubscribeFrame(
  taskId: string,
  published: AgentExecutionEvent,
  saved?: { stamped: AgentExecutionEvent; currentTask: Task | undefined }
): ResubscribeFrame | undefined {
  switch (published.kind) {
    case 'message':
      return undefined;
    case 'task': {
      if (published.data.id !== taskId) {
        return undefined;
      }
      // Cloned now: the store's task may change once the caller returns.
      const task = structuredClone(saved?.currentTask ?? published.data);
      if (!saved) {
        delete task.generation;
        delete task.timeline;
      }
      return { response: { payload: { $case: 'task', value: task } }, generation: task.generation };
    }
    case 'statusUpdate': {
      // ResultManager returns the event itself when the store ignored the update.
      if (published.data.taskId !== taskId || saved?.stamped === published) {
        return undefined;
      }
      const update =
        saved?.stamped.kind === 'statusUpdate'
          ? saved.stamped.data
          : { ...published.data, generation: undefined };
      return {
        response: { payload: { $case: 'statusUpdate', value: update } },
        generation: update.generation,
      };
    }
    case 'artifactUpdate': {
      if (published.data.taskId !== taskId || saved?.stamped === published) {
        return undefined;
      }
      const update =
        saved?.stamped.kind === 'artifactUpdate'
          ? saved.stamped.data
          : {
              ...published.data,
              generation: undefined,
              artifact: published.data.artifact && {
                ...published.data.artifact,
                startGeneration: undefined,
                endGeneration: undefined,
              },
            };
      return {
        response: { payload: { $case: 'artifactUpdate', value: update } },
        generation: update.generation,
      };
    }
    default:
      assertUnreachableEvent(published);
  }
}
