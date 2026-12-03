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
  Role,
  TaskPushNotificationConfig,
  SendMessageConfiguration,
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
import { ExecutionEventQueue } from '../events/execution_event_queue.js';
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
import {
  AUTH_REQUIRED_STATE_LIST,
  INPUT_REQUIRED_STATE_LIST,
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
  private readonly activeDrains = new WeakMap<ExecutionEventBus, BusPersistenceDrain>();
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
   * Returns the single active persistence drain for `eventBus`, creating and
   * starting one synchronously if none is reusable. Execution callers ignore
   * retiring drains so follow-up turns attach a live queue; `resubscribe`
   * reuses retiring drains until they finish so in-flight terminal events still
   * land.
   */
  private _ensureActiveDrain(
    eventBus: ExecutionEventBus,
    taskId: string,
    context: ServerCallContext,
    claimExecution: boolean,
    pushStreamConfig?: SendMessageConfiguration
  ): { drain: BusPersistenceDrain; claimedOwnership: boolean } {
    const existingDrain = this.activeDrains.get(eventBus);
    if (
      existingDrain &&
      !existingDrain.isFinished() &&
      (!claimExecution || !existingDrain.isRetiring())
    ) {
      if (claimExecution) {
        const claimedOwnership = existingDrain.claimExecutionOwner(context, pushStreamConfig);
        return { drain: existingDrain, claimedOwnership };
      }
      return { drain: existingDrain, claimedOwnership: false };
    }

    const createdDrain = new BusPersistenceDrain({
      eventBus,
      taskId,
      taskStore: this.taskStore,
      plugins: this.plugins,
      callContext: context,
      hasExecutionOwner: claimExecution,
      pushStreamConfig: claimExecution ? pushStreamConfig : undefined,
      activeDrains: this.activeDrains,
      sendPushNotification: (pushContext, streamResponse, taskSnapshot) =>
        this._sendPushNotificationIfNeeded(pushContext, streamResponse, taskSnapshot),
    });
    this.activeDrains.set(eventBus, createdDrain);
    return { drain: createdDrain, claimedOwnership: claimExecution };
  }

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
        if (event.data.status?.state !== undefined) {
          executionState.latestState = event.data.status.state;
        }
      } else if (event.kind === 'statusUpdate' && event.data.status?.state !== undefined) {
        executionState.latestState = event.data.status.state;
      } else if (event.kind === 'message') {
        executionState.latestState = undefined;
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
      if (
        executionState.inFlightCount === 0 &&
        this.activeExecutions.get(eventBus) === executionState
      ) {
        this.activeExecutions.delete(eventBus);
      }
      if (shouldSettle) {
        this._settleBus(taskId, eventBus, executionState.latestState, context);
      }
    };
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
    const releaseExecution = this._attachExecutionTracker(taskId, eventBus, requestContext.context);
    this.agentExecutor
      .execute(requestContext, eventBus)
      .catch((executionError: unknown) => {
        // Promises can reject with any value, so coerce defensively
        // before reading `.message`.
        const errorMessage = extractErrorMessage(executionError);
        console.error(
          `Agent execution failed for message ${finalMessageForAgent.messageId}:`,
          executionError
        );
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
          !errorTask.history?.find(
            (historyMessage) => historyMessage.messageId === finalMessageForAgent.messageId
          )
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
   * Settles the event bus once the executor returns. Terminal states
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
    this.agentExecutor
      .execute(requestContext, eventBus)
      .catch((executionError: unknown) => {
        const errorMessage = extractErrorMessage(executionError);
        console.error(
          `Agent execution failed for stream message ${finalMessageForAgent.messageId}:`,
          executionError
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
            !errorTask.history?.find(
              (historyMessage) => historyMessage.messageId === finalMessageForAgent.messageId
            )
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
    const historyLengthConfig = params.configuration;
    const { drain } = this._ensureActiveDrain(eventBus, taskId, context, true);
    drain.setLatestUserMessage(incomingMessage);

    if (isBlocking) {
      // Blocking mode normally resolves after the shared persistence drain
      // finishes. AUTH_REQUIRED resolves early with a snapshot while the drain
      // continues in the background for out-of-band resumption.
      return new Promise<Message | Task>((resolve, reject) => {
        let latestResult: Message | Task | undefined;
        let settled = false;
        let unsubscribe = (): void => {};

        const subscriber: DrainSubscriber = {
          onEvent: (item: StampedDrainItem) => {
            if (settled) {
              return;
            }
            if (item.stampedEvent.kind === 'message') {
              latestResult = structuredClone(item.stampedEvent.data);
              return;
            }
            if (item.currentTask) {
              latestResult = structuredClone(item.currentTask);
            }
            if (
              item.stampedEvent.kind === 'statusUpdate' &&
              item.stampedEvent.data.status &&
              AUTH_REQUIRED_STATE_LIST.includes(item.stampedEvent.data.status.state) &&
              item.currentTask
            ) {
              settled = true;
              drain.markDetachedExecutionCaller();
              unsubscribe();
              const snapshot = structuredClone(item.currentTask);
              applyHistoryLengthSemantics(snapshot, historyLengthConfig ?? {});
              resolve(snapshot);
            }
          },
          onError: (processingError: unknown): boolean => {
            if (settled) {
              return false;
            }
            settled = true;
            unsubscribe();
            reject(processingError);
            return true;
          },
          onFinish: () => {
            if (settled) {
              return;
            }
            settled = true;
            unsubscribe();
            if (!latestResult) {
              reject(
                new A2AError(
                  'Agent execution finished without a result, and no task context found.'
                )
              );
              return;
            }
            if (isTask(latestResult)) {
              applyHistoryLengthSemantics(latestResult, historyLengthConfig ?? {});
            }
            resolve(latestResult);
          },
        };

        unsubscribe = drain.subscribe(subscriber);
        this._runExecutor(taskId, eventBus, requestContext, finalMessageForAgent);
      });
    } else {
      // Non-blocking mode resolves with the first task/message event.
      return new Promise<Message | Task>((resolve, reject) => {
        let settled = false;
        let unsubscribe = (): void => {};

        const subscriber: DrainSubscriber = {
          onEvent: (item: StampedDrainItem) => {
            if (settled) {
              return;
            }
            const firstResult =
              item.stampedEvent.kind === 'message'
                ? structuredClone(item.stampedEvent.data)
                : item.currentTask
                  ? structuredClone(item.currentTask)
                  : undefined;
            if (!firstResult) {
              return;
            }
            settled = true;
            drain.markDetachedExecutionCaller();
            unsubscribe();
            if (isTask(firstResult)) {
              applyHistoryLengthSemantics(firstResult, historyLengthConfig ?? {});
            }
            resolve(firstResult);
          },
          onError: (processingError: unknown): boolean => {
            if (settled) {
              return false;
            }
            settled = true;
            unsubscribe();
            reject(processingError);
            return true;
          },
          onFinish: () => {
            if (settled) {
              return;
            }
            settled = true;
            unsubscribe();
            reject(
              new RequestMalformedError('Execution finished before a message or task was produced.')
            );
          },
        };

        unsubscribe = drain.subscribe(subscriber);
        this._runExecutor(taskId, eventBus, requestContext, finalMessageForAgent);
      });
    }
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

    // Decouple persistence ownership from the caller's stream iterator so
    // explicit early generator closure (`break` / `return()`) or paused reads
    // neither abandon task persistence nor force `cancelTask` to attach a
    // duplicate `ResultManager`.
    const deliveryBuffer = new StreamDeliveryBuffer<StreamResponse>();
    const { drain } = this._ensureActiveDrain(
      eventBus,
      taskId,
      context,
      true,
      params.configuration
    );
    drain.setLatestUserMessage(incomingMessage);

    let streamPattern = StreamPattern.UNDETERMINED;
    let unsubscribe = (): void => {};

    const subscriber: DrainSubscriber = {
      onEvent: (item: StampedDrainItem) => {
        if (deliveryBuffer.isConsumerClosed() || deliveryBuffer.isFinished()) {
          return;
        }
        try {
          streamPattern = this._advanceStreamPattern(item.stampedEvent, streamPattern);
        } catch (patternError) {
          deliveryBuffer.pushError(patternError);
          deliveryBuffer.finish();
          unsubscribe();
          return;
        }

        if (
          streamPattern === StreamPattern.TASK_LIFECYCLE &&
          (item.stampedEvent.kind === 'statusUpdate' ||
            item.stampedEvent.kind === 'artifactUpdate') &&
          item.stampedEvent === item.publishedEvent
        ) {
          return;
        }

        const streamResponse = toClonedStreamResponse(item);
        if (streamResponse.payload?.$case === 'task') {
          applyHistoryLengthSemantics(streamResponse.payload.value, params.configuration ?? {});
        }
        deliveryBuffer.pushValue(streamResponse);

        if (streamPattern === StreamPattern.MESSAGE_ONLY) {
          deliveryBuffer.finish();
          unsubscribe();
        }
      },
      onError: (processingError: unknown): boolean => {
        if (deliveryBuffer.isConsumerClosed()) {
          return false;
        }
        deliveryBuffer.pushError(processingError);
        deliveryBuffer.finish();
        unsubscribe();
        return true;
      },
      onFinish: () => {
        deliveryBuffer.finish();
        unsubscribe();
      },
    };

    unsubscribe = drain.subscribe(subscriber);
    this._runStreamExecutor(taskId, eventBus, requestContext);

    try {
      for await (const streamResponse of deliveryBuffer.items()) {
        yield streamResponse;
      }
    } finally {
      if (!deliveryBuffer.isFinished()) {
        drain.markDetachedExecutionCaller();
      }
      deliveryBuffer.closeConsumer();
      unsubscribe();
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

    const eventBus = this.eventBusManager.getByTaskId(taskId, context);

    if (eventBus) {
      let activeDrain = this.activeDrains.get(eventBus);
      if (activeDrain?.isRetiring()) {
        await activeDrain.wait();
        activeDrain = this.activeDrains.get(eventBus);
      }

      if (activeDrain?.hasExecutionOwner) {
        await this.agentExecutor.cancelTask(taskId, eventBus);
        // Wait for the execution's existing persistence owner to finish saving
        // instead of attaching a second ResultManager that would re-apply
        // live `append: true` artifact updates.
        await activeDrain.wait();
      } else {
        // Re-check persisted state in case a retiring or finished drain just
        // persisted a terminal transition before `_settleBus` removed `eventBus`.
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

        const currentBus = this.eventBusManager.getByTaskId(taskId, context);
        if (currentBus) {
          const { drain, claimedOwnership } = this._ensureActiveDrain(
            currentBus,
            taskId,
            context,
            true
          );
          try {
            await this.agentExecutor.cancelTask(taskId, currentBus);
          } catch (cancelError) {
            if (claimedOwnership) {
              drain.releaseExecutionOwner();
            }
            throw cancelError;
          }
          await drain.wait();
        } else {
          await this._persistDirectCancellation(refreshedTask, context);
        }
      }
    } else {
      await this._persistDirectCancellation(task, context);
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

  private async _persistDirectCancellation(task: Task, context: ServerCallContext): Promise<void> {
    // Route through ResultManager so the per-task write lock and terminal-state
    // guard prevent clobbering a concurrent terminal transition.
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
    await new ResultManager(this.taskStore, context, this.plugins).processEvent(
      AgentEvent.statusUpdate({
        taskId: task.id,
        contextId: task.contextId,
        status: {
          state: TaskState.TASK_STATE_CANCELED,
          message: cancelMessage,
          timestamp: new Date().toISOString(),
        },
        metadata: {},
      })
    );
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

    // Subscribe to the active persistence drain BEFORE loading the task so
    // in-flight writes are buffered and never lost across the load boundary.
    const eventBus = this.eventBusManager.getByTaskId(taskId, context);
    const deliveryBuffer = eventBus ? new StreamDeliveryBuffer<StampedDrainItem>() : undefined;
    let unsubscribe = (): void => {};

    if (eventBus && deliveryBuffer) {
      const { drain } = this._ensureActiveDrain(eventBus, taskId, context, false);
      const subscriber: DrainSubscriber = {
        onEvent: (item: StampedDrainItem) => {
          if (deliveryBuffer.isConsumerClosed() || deliveryBuffer.isFinished()) {
            return;
          }
          deliveryBuffer.pushValue(item);
        },
        onError: (processingError: unknown): boolean => {
          if (!deliveryBuffer.isConsumerClosed()) {
            deliveryBuffer.pushError(processingError);
            deliveryBuffer.finish();
          }
          unsubscribe();
          return false;
        },
        onFinish: () => {
          deliveryBuffer.finish();
          unsubscribe();
        },
      };
      unsubscribe = drain.subscribe(subscriber);
    }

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

      // The first event MUST be a Task representing the current state at
      // the time of subscription.
      yield { payload: { $case: 'task', value: task } };

      // No active event bus means no live executor to drain from — but
      // the snapshot above is still a valid response. Closing the stream
      // here (instead of throwing) lets clients reconnect to a
      // long-running task after server restart, executor pause, or an
      // INPUT_REQUIRED bus-sleep window.
      if (!deliveryBuffer) {
        return;
      }

      let lastEmittedGeneration: number | undefined = task.generation;
      for await (const item of deliveryBuffer.items()) {
        const stamped = item.stampedEvent;
        if (stamped.kind === 'message') {
          continue;
        }
        if (stamped.kind === 'task' && stamped.data.id !== taskId) {
          continue;
        }
        if (
          (stamped.kind === 'statusUpdate' || stamped.kind === 'artifactUpdate') &&
          stamped.data.taskId !== taskId
        ) {
          continue;
        }
        if (
          (stamped.kind === 'statusUpdate' || stamped.kind === 'artifactUpdate') &&
          stamped === item.publishedEvent
        ) {
          continue;
        }

        const eventGeneration =
          stamped.kind === 'task'
            ? (item.currentTask?.generation ?? stamped.data.generation)
            : stamped.data.generation;

        // Suppress pre-snapshot writes and unchanged Task echoes with a generation
        // already emitted on this stream (§3.2.7).
        if (
          eventGeneration !== undefined &&
          lastEmittedGeneration !== undefined &&
          eventGeneration <= lastEmittedGeneration
        ) {
          continue;
        }

        if (eventGeneration !== undefined) {
          lastEmittedGeneration = eventGeneration;
        }

        yield toClonedStreamResponse(item);
      }
    } finally {
      deliveryBuffer?.closeConsumer();
      unsubscribe();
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

/**
 * Applies `historyLength` and `timelineLength` semantics (§3.2.4):
 * - undefined: return all entries
 * - 0: omit the corresponding field
 * - N > 0: return at most N most recent entries
 */
function applyHistoryLengthSemantics(
  task: Task,
  params: { historyLength?: number; timelineLength?: number }
): void {
  if (params.historyLength !== undefined) {
    if (params.historyLength <= 0) {
      task.history = [];
    } else {
      task.history = (task.history ?? []).slice(-params.historyLength);
    }
  }
  if (params.timelineLength !== undefined) {
    if (params.timelineLength <= 0) {
      delete task.timeline;
    } else if (task.timeline !== undefined) {
      task.timeline = task.timeline.slice(-params.timelineLength);
    }
  }
}

/**
 * Maps a stamped {@link StampedDrainItem} to a deep-cloned `StreamResponse`
 * so push senders and sibling subscribers cannot mutate shared state.
 */
function toClonedStreamResponse(item: StampedDrainItem): StreamResponse {
  switch (item.stampedEvent.kind) {
    case 'task': {
      const fullTask = item.currentTask ?? item.stampedEvent.data;
      return { payload: { $case: 'task', value: structuredClone(fullTask) } };
    }
    case 'message':
      return { payload: { $case: 'message', value: structuredClone(item.stampedEvent.data) } };
    case 'statusUpdate':
      return {
        payload: { $case: 'statusUpdate', value: structuredClone(item.stampedEvent.data) },
      };
    case 'artifactUpdate':
      return {
        payload: { $case: 'artifactUpdate', value: structuredClone(item.stampedEvent.data) },
      };
    default:
      assertUnreachableEvent(item.stampedEvent);
  }
}

interface ActiveBusExecution {
  inFlightCount: number;
  latestState: TaskState | undefined;
  settled: boolean;
}

interface StampedDrainItem {
  publishedEvent: AgentExecutionEvent;
  stampedEvent: AgentExecutionEvent;
  currentTask: Task | undefined;
}

interface DrainSubscriber {
  onEvent(item: StampedDrainItem): void;
  /** Returns `true` iff an active execution caller received `error`. */
  onError(error: unknown): boolean;
  onFinish(): void;
}

function isQueueTerminatingEvent(publishedEvent: AgentExecutionEvent): boolean {
  return (
    publishedEvent.kind === 'message' ||
    (publishedEvent.kind === 'statusUpdate' &&
      publishedEvent.data.status !== undefined &&
      (TERMINAL_STATE_LIST.includes(publishedEvent.data.status.state) ||
        INPUT_REQUIRED_STATE_LIST.includes(publishedEvent.data.status.state)))
  );
}

interface BusPersistenceDrainOptions {
  eventBus: ExecutionEventBus;
  taskId: string;
  taskStore: TaskStore;
  plugins: PluginManager;
  callContext: ServerCallContext;
  hasExecutionOwner: boolean;
  pushStreamConfig?: SendMessageConfiguration;
  activeDrains: WeakMap<ExecutionEventBus, BusPersistenceDrain>;
  sendPushNotification: (
    context: ServerCallContext,
    streamResponse: StreamResponse,
    task?: Task
  ) => Promise<void>;
}

/**
 * Single persistence loop per active {@link ExecutionEventBus}. Persists each
 * event once via {@link ResultManager}, dispatches push notifications once, and
 * fans out the server-stamped result to all attached consumers.
 */
class BusPersistenceDrain {
  private readonly eventBus: ExecutionEventBus;
  private readonly taskId: string;
  private readonly taskStore: TaskStore;
  private readonly plugins: PluginManager;
  private readonly activeDrains: WeakMap<ExecutionEventBus, BusPersistenceDrain>;
  private readonly sendPushNotification: BusPersistenceDrainOptions['sendPushNotification'];
  private readonly eventQueue: ExecutionEventQueue;
  private readonly subscribers = new Set<DrainSubscriber>();
  private readonly settledPromise: Promise<void>;

  private resultManager: ResultManager;
  private callContext: ServerCallContext;
  private pushStreamConfig?: SendMessageConfiguration;
  private executionOwned: boolean;
  private hadDetachedExecutionCaller = false;
  private retiring = false;
  private finished = false;
  private processingError?: unknown;
  private hasError = false;

  constructor(options: BusPersistenceDrainOptions) {
    this.eventBus = options.eventBus;
    this.taskId = options.taskId;
    this.taskStore = options.taskStore;
    this.plugins = options.plugins;
    this.callContext = options.callContext;
    this.executionOwned = options.hasExecutionOwner;
    this.pushStreamConfig = options.pushStreamConfig;
    this.activeDrains = options.activeDrains;
    this.sendPushNotification = options.sendPushNotification;

    this.eventQueue = new ExecutionEventQueue(this.eventBus);
    this.eventBus.on('event', this.handlePublishedEvent);
    this.resultManager = new ResultManager(this.taskStore, this.callContext, this.plugins);
    this.settledPromise = this.run();
  }

  private readonly handlePublishedEvent = (publishedEvent: AgentExecutionEvent): void => {
    if (isQueueTerminatingEvent(publishedEvent)) {
      // Retire on publish so follow-up turns do not attach while earlier events are still saving;
      // ExecutionEventQueue.stop() detaches from the bus while still draining buffered items.
      this.retiring = true;
      this.eventQueue.stop();
      this.eventBus.off('event', this.handlePublishedEvent);
    }
  };

  public get hasExecutionOwner(): boolean {
    return this.executionOwned;
  }

  public isRetiring(): boolean {
    return this.retiring;
  }

  public isFinished(): boolean {
    return this.finished;
  }

  public setLatestUserMessage(incomingMessage: Message): void {
    this.resultManager.setContext(incomingMessage);
  }

  public markDetachedExecutionCaller(): void {
    this.hadDetachedExecutionCaller = true;
  }

  public claimExecutionOwner(
    executionContext: ServerCallContext,
    streamHistoryConfig?: SendMessageConfiguration
  ): boolean {
    if (!this.executionOwned) {
      this.executionOwned = true;
      this.resultManager = new ResultManager(this.taskStore, executionContext, this.plugins);
      this.callContext = executionContext;
      this.pushStreamConfig = streamHistoryConfig;
      return true;
    }
    this.callContext = executionContext;
    return false;
  }

  public releaseExecutionOwner(): void {
    this.executionOwned = false;
    this.stopIfUnownedAndIdle();
  }

  public subscribe(subscriber: DrainSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      if (!this.subscribers.delete(subscriber)) {
        return;
      }
      this.stopIfUnownedAndIdle();
    };
  }

  public async wait(): Promise<void> {
    await this.settledPromise;
    if (this.hasError) {
      throw this.processingError;
    }
  }

  private stopIfUnownedAndIdle(): void {
    if (!this.executionOwned && this.subscribers.size === 0 && !this.finished) {
      this.retiring = true;
      this.finished = true;
      if (this.activeDrains.get(this.eventBus) === this) {
        this.activeDrains.delete(this.eventBus);
      }
      this.eventBus.off('event', this.handlePublishedEvent);
      this.eventQueue.stop();
    }
  }

  private async run(): Promise<void> {
    let activeResultManager = this.resultManager;
    try {
      for await (const publishedEvent of this.eventQueue.events()) {
        activeResultManager = this.resultManager;
        const isTerminatingEvent = isQueueTerminatingEvent(publishedEvent);
        if (isTerminatingEvent) {
          // Detach before async I/O so follow-up turns cannot buffer into a retiring drain.
          this.retiring = true;
          this.eventQueue.stop();
        }

        const stampedEvent = await activeResultManager.processEvent(publishedEvent);
        const currentTask = activeResultManager.getCurrentTask();
        const drainItem: StampedDrainItem = {
          publishedEvent,
          stampedEvent,
          currentTask,
        };

        const isIgnoredUnpersistedUpdate =
          (publishedEvent.kind === 'statusUpdate' || publishedEvent.kind === 'artifactUpdate') &&
          stampedEvent === publishedEvent;

        if (!isIgnoredUnpersistedUpdate) {
          try {
            const pushStreamResponse = toClonedStreamResponse(drainItem);
            if (this.pushStreamConfig && pushStreamResponse.payload?.$case === 'task') {
              applyHistoryLengthSemantics(pushStreamResponse.payload.value, this.pushStreamConfig);
            }
            await this.sendPushNotification(
              this.callContext,
              pushStreamResponse,
              currentTask ? structuredClone(currentTask) : undefined
            );
          } catch (pushError) {
            console.error(`Error sending push notification: ${pushError}`);
          }
        }

        if (isTerminatingEvent) {
          // Evict before fan-out so a stream consumer breaking synchronously cannot
          // attach its next turn to this finished drain.
          this.finished = true;
          if (this.activeDrains.get(this.eventBus) === this) {
            this.activeDrains.delete(this.eventBus);
          }
        }

        for (const subscriber of [...this.subscribers]) {
          subscriber.onEvent(drainItem);
        }
      }
    } catch (processingError) {
      this.hasError = true;
      this.processingError = processingError;
      console.error(`Event processing loop failed for task ${this.taskId}:`, processingError);

      let deliveredToExecutionCaller = false;
      for (const subscriber of [...this.subscribers]) {
        if (subscriber.onError(processingError)) {
          deliveredToExecutionCaller = true;
        }
      }
      if (!deliveredToExecutionCaller && this.hadDetachedExecutionCaller) {
        await this.persistFailedStatus(processingError, activeResultManager);
      }
    } finally {
      this.retiring = true;
      this.finished = true;
      if (this.activeDrains.get(this.eventBus) === this) {
        this.activeDrains.delete(this.eventBus);
      }
      this.eventBus.off('event', this.handlePublishedEvent);
      this.eventQueue.stop();
      for (const subscriber of [...this.subscribers]) {
        subscriber.onFinish();
      }
    }
  }

  private async persistFailedStatus(
    processingError: unknown,
    activeResultManager: ResultManager
  ): Promise<void> {
    const currentTask = activeResultManager.getCurrentTask() ?? this.resultManager.getCurrentTask();
    const errorMessage =
      (processingError instanceof Error && processingError.message) || 'Unknown error';
    if (!currentTask) {
      console.error(`Event processing loop failed for task ${this.taskId}: ${errorMessage}`);
      return;
    }

    const statusUpdateFailed: TaskStatusUpdateEvent = {
      taskId: currentTask.id,
      contextId: currentTask.contextId,
      status: {
        state: TaskState.TASK_STATE_FAILED,
        message: {
          role: Role.ROLE_AGENT,
          messageId: crypto.randomUUID(),
          taskId: currentTask.id,
          contextId: currentTask.contextId,
          parts: [
            {
              content: { $case: 'text', value: `Event processing loop failed: ${errorMessage}` },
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

    try {
      await activeResultManager.processEvent(AgentEvent.statusUpdate(statusUpdateFailed));
    } catch (persistError) {
      console.error(
        `Event processing loop failed for task ${this.taskId}: ${(persistError instanceof Error && persistError.message) || 'Unknown error'}`
      );
    }
  }
}

type StreamBufferEntry<Item> = { kind: 'value'; value: Item } | { kind: 'error'; error: unknown };

/**
 * Single-producer / single-consumer FIFO buffer decoupling an execution's
 * persistence loop from the public `sendMessageStream` and `resubscribe`
 * async generators. Closing the consumer early (`break` / `return()`) discards
 * unread items and turns subsequent pushes into no-ops while allowing the
 * persistence drain to complete independently.
 */
class StreamDeliveryBuffer<Item> {
  private readonly queue: StreamBufferEntry<Item>[] = [];
  private wakeConsumer?: () => void;
  private finished = false;
  private consumerClosed = false;

  public isFinished(): boolean {
    return this.finished;
  }

  public isConsumerClosed(): boolean {
    return this.consumerClosed;
  }

  public pushValue(value: Item): void {
    if (this.consumerClosed || this.finished) {
      return;
    }
    this.queue.push({ kind: 'value', value });
    this._notify();
  }

  public pushError(error: unknown): void {
    if (this.consumerClosed || this.finished) {
      return;
    }
    this.queue.push({ kind: 'error', error });
    this._notify();
  }

  public finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this._notify();
  }

  public closeConsumer(): void {
    if (this.consumerClosed) {
      return;
    }
    this.consumerClosed = true;
    this.queue.length = 0;
    this._notify();
  }

  public async *items(): AsyncGenerator<Item, void, undefined> {
    while (!this.consumerClosed) {
      if (this.queue.length > 0) {
        const entry = this.queue.shift()!;
        if (entry.kind === 'error') {
          throw entry.error;
        }
        yield entry.value;
      } else if (this.finished) {
        break;
      } else {
        await new Promise<void>((resolve) => {
          this.wakeConsumer = resolve;
        });
      }
    }
  }

  private _notify(): void {
    if (this.wakeConsumer) {
      const wake = this.wakeConsumer;
      this.wakeConsumer = undefined;
      wake();
    }
  }
}
