import {
  Message,
  Task,
  TaskMessageUpdateEvent,
  TaskState,
  TaskStatusUpdateEvent,
  Role,
} from '../../index.js';
import type { SendMessageConfiguration, StreamResponse } from '../../index.js';
import {
  AgentExecutionEvent,
  AgentEvent,
  assertUnreachableEvent,
  ExecutionEventBus,
} from '../events/execution_event_bus.js';
import { ResultManager } from '../result_manager.js';
import { TaskStore } from '../store.js';
import { ServerCallContext } from '../context.js';
import { applyHistoryLengthSemantics, isStreamStopEvent, TERMINAL_STATE_LIST } from '../utils.js';
import type { PluginManager } from '../../plugins/types.js';

/** One processed bus event, delivered to every subscriber whose slice includes it. */
export interface DrainItem {
  /** Position of the event in publish order on the drain's bus. */
  index: number;
  /** The event as saved, carrying server-assigned fields such as `generation`. */
  stampedEvent: AgentExecutionEvent;
  /**
   * The task after this event, borrowed from the {@link ResultManager}. Copy
   * what you need inside `onEvent`: the object may change once it returns.
   */
  currentTask: Task | undefined;
}

export interface DrainSubscriber {
  onEvent(item: DrainItem): void;
  /** A client message appended to the task by another request (A2A 1.1+). */
  onMessageUpdate?(update: TaskMessageUpdateEvent): void;
  /** Processing an event in this subscriber's slice failed. */
  onError(error: unknown): void;
  /** The drain stopped; nothing more will be delivered. */
  onFinish(): void;
}

/** A client message appended to an existing task, ready to deliver and push. */
export interface MessageUpdateEntry {
  update: TaskMessageUpdateEvent;
  task: Task;
  context: ServerCallContext;
}

/**
 * The request joining a drain. Events published from then on are saved and
 * pushed in its context, except for a cancel: it starts no turn of its own, so
 * it keeps the context of the request already on the drain, if there is one.
 */
export interface ExecutionScopeInit {
  callContext: ServerCallContext;
  userMessage?: Message;
  /** Trims pushed Task payloads like the request's own responses. Unset pushes the full Task. */
  pushConfig?: SendMessageConfiguration;
  isCancel?: boolean;
}

/** A request's place in a drain. */
export interface DrainMembership {
  /** Delivers the events published after the request joined. */
  listen(subscriber: DrainSubscriber): void;
  /** Stops delivery: the request has its result, or its caller went away. */
  leave(): void;
  /**
   * Withdraws a join, such as a cancel the executor refused. A join whose
   * slice already got events can't be withdrawn: it stops extending the drain.
   */
  abandon(): void;
  /**
   * Keeps the request on the drain without extending it past a stop event,
   * such as a cancel the executor only flagged: the drain stops where it would
   * have without it, but still saves what a running execution publishes before then.
   */
  stopExtending(): void;
  /** Whether a terminal status was published before the request joined and isn't processed yet. */
  joinedAfterTerminal(): boolean;
  /**
   * Resolves when the drain stops; rejects if one of this request's events
   * failed to save, or if the drain stopped on a failed save before anything
   * was published after the request joined.
   */
  wait(): Promise<void>;
}

export interface DrainDependencies {
  taskStore: TaskStore;
  plugins: PluginManager;
  /** Unset when push notifications are off, so no payload is built. */
  sendPushNotification?(
    context: ServerCallContext,
    streamResponse: StreamResponse,
    task?: Task
  ): Promise<void>;
  /** Called after the store saved or ignored an event, with the event as published. */
  onSaved(eventBus: ExecutionEventBus, published: AgentExecutionEvent, item: DrainItem): void;
  /** Called in generation order when a client message is appended to the task. */
  onMessageUpdate(eventBus: ExecutionEventBus, update: TaskMessageUpdateEvent): void;
  /** Called when a drain on `eventBus` stops. */
  onDrainEnded(eventBus: ExecutionEventBus): void;
}

/**
 * Maps a {@link DrainItem} to a deep-cloned `StreamResponse`, so push senders
 * and other subscribers cannot change shared state.
 */
export function toClonedStreamResponse(item: DrainItem): StreamResponse {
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

/** Owns a handler's drains: at most one drain per bus that requests can join. */
export class DrainRegistry {
  private readonly dependencies: DrainDependencies;
  private readonly drains = new WeakMap<ExecutionEventBus, BusPersistenceDrain>();

  constructor(dependencies: DrainDependencies) {
    this.dependencies = dependencies;
  }

  /** Whether a request joining `eventBus` now would land on a running drain. */
  hasJoinableDrain(eventBus: ExecutionEventBus): boolean {
    return this.drains.get(eventBus)?.joinable === true;
  }

  /** Whether a drain on `eventBus` is still saving events. */
  isDraining(eventBus: ExecutionEventBus): boolean {
    return this.drains.has(eventBus);
  }

  /**
   * Delivers a client message appended to a task to open streams, watchers and
   * push configs. When a drain is running on `eventBus`, it orders the update
   * by generation against any event currently being saved.
   */
  deliverMessageUpdate(eventBus: ExecutionEventBus | undefined, entry: MessageUpdateEntry): void {
    const drain = eventBus ? this.drains.get(eventBus) : undefined;
    if (drain) {
      drain.offerMessageUpdate(entry);
      return;
    }
    if (eventBus) {
      this.dependencies.onMessageUpdate(eventBus, entry.update);
    }
    pushMessageUpdate(this.dependencies, entry);
  }

  /** Joins the bus's drain, starting one when none can be joined. */
  join(eventBus: ExecutionEventBus, taskId: string, init: ExecutionScopeInit): DrainMembership {
    let drain = this.drains.get(eventBus);
    if (!drain?.joinable) {
      drain = new BusPersistenceDrain(eventBus, taskId, this.dependencies, (finishedDrain) => {
        if (this.drains.get(eventBus) === finishedDrain) {
          this.drains.delete(eventBus);
        }
        this.dependencies.onDrainEnded(eventBus);
      });
      this.drains.set(eventBus, drain);
    }
    const scope = drain.addScope(init);

    const joinedDrain = drain;
    let unsubscribe = (): void => {};
    return {
      listen: (subscriber) => {
        unsubscribe = joinedDrain.subscribe(subscriber, scope.fromIndex);
      },
      leave: () => {
        unsubscribe();
        scope.callerAttached = false;
      },
      abandon: () => joinedDrain.abandonScope(scope),
      stopExtending: () => joinedDrain.stopExtending(scope),
      joinedAfterTerminal: () => joinedDrain.terminalPendingBefore(scope.fromIndex),
      wait: () => joinedDrain.wait(scope),
    };
  }
}

interface ExecutionScope {
  readonly fromIndex: number;
  readonly callContext: ServerCallContext;
  readonly resultManager: ResultManager;
  readonly pushConfig?: SendMessageConfiguration;
  callerAttached: boolean;
  /** Whether the drain keeps going past a stop event for this request. */
  extendsDrain: boolean;
  /**
   * The request whose caller decides whether a failed event is saved as FAILED:
   * the request itself, or for a cancel, the turn it joined (none on a fresh drain).
   */
  owner?: ExecutionScope;
}

/** A status update or Task whose state is terminal. */
function hasTerminalState(event: AgentExecutionEvent): boolean {
  const state =
    event.kind === 'statusUpdate' || event.kind === 'task' ? event.data.status?.state : undefined;
  return state !== undefined && TERMINAL_STATE_LIST.includes(state);
}

function isIgnoredUpdate(published: AgentExecutionEvent, stamped: AgentExecutionEvent): boolean {
  return (
    (published.kind === 'statusUpdate' || published.kind === 'artifactUpdate') &&
    stamped === published
  );
}

/** The server-assigned generation of a saved event, if any. */
function stampedEventGeneration(
  stamped: AgentExecutionEvent,
  currentTask: Task | undefined
): number | undefined {
  switch (stamped.kind) {
    case 'task':
      return stamped.data.generation ?? currentTask?.generation;
    case 'statusUpdate':
    case 'artifactUpdate':
      return stamped.data.generation;
    default:
      return undefined;
  }
}

function pushMessageUpdate(dependencies: DrainDependencies, entry: MessageUpdateEntry): void {
  if (!dependencies.sendPushNotification) {
    return;
  }
  void dependencies
    .sendPushNotification(
      entry.context,
      { payload: { $case: 'messageUpdate', value: structuredClone(entry.update) } },
      entry.task
    )
    .catch((pushError) => {
      console.error(`Error sending push notification: ${pushError}`);
    });
}

/**
 * Saves a bus's events in publish order, once each, and delivers every
 * processed event to the subscribers whose slice includes it. Each request
 * that joins adds a scope, so its events are saved and pushed in its own context.
 *
 * The drain stops at a Message or INPUT_REQUIRED, unless a request joined after
 * that event was published; the events after it then belong to that request.
 * A terminal status always stops it, and so does the end of the bus.
 */
class BusPersistenceDrain {
  private readonly eventBus: ExecutionEventBus;
  private readonly taskId: string;
  private readonly dependencies: DrainDependencies;
  private readonly onFinished: (drain: BusPersistenceDrain) => void;
  private readonly inbox: AgentExecutionEvent[] = [];
  private readonly scopes: ExecutionScope[] = [];
  /** Events that failed to save, by index, for `wait`. */
  private readonly failures: { index: number; cause: unknown }[] = [];
  /** Indexes of published events with a terminal state that the drain hasn't moved past. */
  private readonly pendingTerminals: number[] = [];
  /** Client message updates held while an event is between save and delivery. */
  private readonly pendingMessageUpdates: MessageUpdateEntry[] = [];
  /** Each subscriber with the index of the first event it receives. */
  private readonly subscribers = new Map<DrainSubscriber, number>();
  private readonly settled: Promise<void>;
  private eventInFlight = false;
  private publishedCount = 0;
  private dispatchedCount = 0;
  private lastJoinIndex = 0;
  /**
   * Scopes `scopeFor` dropped while they kept the drain going, back to the last
   * turn's: a cancel among them can still stop extending it.
   */
  private passedScopes: ExecutionScope[] = [];
  /** Set while the last event the drain handled failed to save. */
  private trailingFailure?: { index: number; cause: unknown };
  /** Index of the last event the drain could have stopped at: a stop event or a failed save; -1 before any. */
  private lastStopIndex = -1;
  private busFinished = false;
  private retired = false;
  private finished = false;
  private wakeRun?: () => void;

  constructor(
    eventBus: ExecutionEventBus,
    taskId: string,
    dependencies: DrainDependencies,
    onFinished: (drain: BusPersistenceDrain) => void
  ) {
    this.eventBus = eventBus;
    this.taskId = taskId;
    this.dependencies = dependencies;
    this.onFinished = onFinished;
    eventBus.on('event', this.handleEvent);
    eventBus.on('finished', this.handleBusFinished);
    // `run` reports its own errors; this guard keeps an unexpected throw (e.g. a
    // task the store returned that can't be cloned) from becoming an unhandled rejection.
    this.settled = this.run().catch((runError) => {
      console.error(`Persistence drain failed for task ${this.taskId}:`, runError);
    });
  }

  get joinable(): boolean {
    return !this.retired && !this.busFinished;
  }

  addScope(init: ExecutionScopeInit): ExecutionScope {
    const running = init.isCancel ? this.scopes.at(-1) : undefined;
    const resultManager =
      running?.resultManager ??
      new ResultManager(this.dependencies.taskStore, init.callContext, this.dependencies.plugins);
    if (init.userMessage) {
      resultManager.setContext(init.userMessage);
    }
    const scope: ExecutionScope = {
      fromIndex: this.publishedCount,
      callContext: running?.callContext ?? init.callContext,
      resultManager,
      pushConfig: running?.pushConfig ?? init.pushConfig,
      callerAttached: true,
      extendsDrain: true,
    };
    scope.owner = init.isCancel ? running?.owner : scope;
    this.scopes.push(scope);
    this.lastJoinIndex = scope.fromIndex;
    return scope;
  }

  /** Whether a terminal state published before `index` is still waiting to be processed. */
  terminalPendingBefore(index: number): boolean {
    return this.pendingTerminals.some((terminalIndex) => terminalIndex < index);
  }

  subscribe(subscriber: DrainSubscriber, firstIndex: number): () => void {
    this.subscribers.set(subscriber, firstIndex);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  /**
   * Delivers a client message update now, or holds it while an event is
   * between save and delivery so streams and pushes see generations in order.
   */
  offerMessageUpdate(entry: MessageUpdateEntry): void {
    if (this.eventInFlight) {
      this.pendingMessageUpdates.push(entry);
    } else {
      this.emitMessageUpdate(entry);
    }
  }

  abandonScope(scope: ExecutionScope): void {
    // Once something was published, the scope's context applies to it, but it
    // no longer keeps the drain going.
    if (this.publishedCount !== scope.fromIndex) {
      this.stopExtending(scope);
      return;
    }
    const position = this.scopes.indexOf(scope);
    if (position !== -1) {
      this.scopes.splice(position, 1);
    }
    if (this.scopes.length === 0) {
      // Nothing was published, so `run` is idle: finish now, before the caller resumes.
      this.finish();
      return;
    }
    this.stopExtendingIfUnneeded();
  }

  stopExtending(scope: ExecutionScope): void {
    // A terminal state published since it joined, such as a CANCELED from the
    // executor, must still be saved.
    if (this.pendingTerminals.some((terminalIndex) => terminalIndex >= scope.fromIndex)) {
      return;
    }
    scope.extendsDrain = false;
    this.stopExtendingIfUnneeded();
  }

  async wait(scope: ExecutionScope): Promise<void> {
    await this.settled;
    // Its own event's failure, or, when nothing was published for it, the
    // failure the drain ended on.
    const failure =
      this.failures.find((failed) => failed.index >= scope.fromIndex) ??
      (this.publishedCount === scope.fromIndex ? this.trailingFailure : undefined);
    if (failure) {
      throw failure.cause;
    }
  }

  /** Recomputes the last join that keeps the drain going, and retires it if none does past the last stop. */
  private stopExtendingIfUnneeded(): void {
    let lastExtending = 0;
    for (const remaining of [...this.passedScopes, ...this.scopes]) {
      if (remaining.extendsDrain) {
        lastExtending = remaining.fromIndex;
      }
    }
    this.lastJoinIndex = lastExtending;
    if (this.lastJoinIndex <= this.lastStopIndex) {
      // No remaining request needs the drain past the last stop event.
      this.retire();
    }
  }

  private readonly handleEvent = (event: AgentExecutionEvent): void => {
    if (hasTerminalState(event)) {
      this.pendingTerminals.push(this.publishedCount);
    }
    this.inbox.push(event);
    this.publishedCount += 1;
    this.wake();
  };

  private readonly handleBusFinished = (): void => {
    this.busFinished = true;
    this.detachFromBus();
    this.wake();
  };

  private async run(): Promise<void> {
    // Events of a scope whose event failed are dropped, up to the next scope.
    let skipBelow = 0;
    try {
      for (let event = await this.nextEvent(); event; event = await this.nextEvent()) {
        const index = this.dispatchedCount++;
        // A terminal status stays pending until the drain moves past it.
        while (this.pendingTerminals.length > 0 && this.pendingTerminals[0] < index) {
          this.pendingTerminals.shift();
        }
        if (index < skipBelow) {
          continue;
        }
        const scope = this.scopeFor(index);

        this.eventInFlight = true;
        let stampedEvent: AgentExecutionEvent;
        try {
          stampedEvent = await scope.resultManager.processEvent(event);
        } catch (processingError) {
          await this.fail(index, scope, processingError);
          // Updates held behind the failed event were still saved.
          this.flushMessageUpdates();
          // Requests that joined after the failed event, even while it was
          // being handled, still get their events processed. A flag-only cancel
          // doesn't keep the drain going past it, as on main.
          const nextScope = this.scopes.find(
            (laterScope) => laterScope.fromIndex > index && laterScope.extendsDrain
          );
          if (!nextScope) {
            break;
          }
          this.lastStopIndex = index;
          skipBelow = nextScope.fromIndex;
          continue;
        }

        this.trailingFailure = undefined;
        const item: DrainItem = {
          index,
          stampedEvent,
          currentTask: scope.resultManager.getCurrentTask(),
        };
        // Release any client message saved before this event before delivering it.
        this.flushMessageUpdatesBefore(stampedEventGeneration(stampedEvent, item.currentTask));
        // Copy the push payload and deliver in the same tick, before the task can change.
        const pushPayload = this.pushPayload(item, scope);
        this.fanOut(item);
        this.dependencies.onSaved(this.eventBus, event, item);
        if (pushPayload) {
          await this.push(scope, pushPayload);
        }
        this.flushMessageUpdates();
        // Decided after saving, so a request that joined meanwhile lands on this
        // drain. A terminal task takes no more turns, so it always ends the drain.
        if (isStreamStopEvent(event)) {
          this.lastStopIndex = index;
          if (
            this.lastJoinIndex <= index ||
            (hasTerminalState(event) && !isIgnoredUpdate(event, stampedEvent))
          ) {
            break;
          }
        }
      }
    } finally {
      this.flushMessageUpdates();
      this.finish();
    }
  }

  /** Retires the drain and tells its subscribers it stopped. Safe to call twice. */
  private finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.retire();
    this.onFinished(this);
    for (const subscriber of [...this.subscribers.keys()]) {
      subscriber.onFinish();
    }
    this.subscribers.clear();
  }

  private async nextEvent(): Promise<AgentExecutionEvent | undefined> {
    while (!this.retired) {
      const event = this.inbox.shift();
      if (event) {
        return event;
      }
      if (this.busFinished) {
        return undefined;
      }
      await new Promise<void>((resolve) => {
        this.wakeRun = resolve;
      });
    }
    return undefined;
  }

  /** The latest scope that joined at or before `index`; older ones are no longer needed. */
  private scopeFor(index: number): ExecutionScope {
    while (this.scopes.length > 1 && this.scopes[1].fromIndex <= index) {
      const passed = this.scopes.shift()!;
      if (passed.extendsDrain) {
        // A turn never stops extending, so the scopes before it no longer count.
        this.passedScopes = passed.owner === passed ? [passed] : [...this.passedScopes, passed];
      }
    }
    return this.scopes[0];
  }

  private fanOut(item: DrainItem): void {
    for (const [subscriber, firstIndex] of [...this.subscribers]) {
      if (item.index >= firstIndex && this.subscribers.has(subscriber)) {
        subscriber.onEvent(item);
      }
    }
  }

  private emitMessageUpdate(entry: MessageUpdateEntry): void {
    for (const subscriber of [...this.subscribers.keys()]) {
      if (subscriber.onMessageUpdate && this.subscribers.has(subscriber)) {
        subscriber.onMessageUpdate(structuredClone(entry.update));
      }
    }
    this.dependencies.onMessageUpdate(this.eventBus, entry.update);
    pushMessageUpdate(this.dependencies, entry);
  }

  /** Emits held message updates strictly older than `generation`, dropping any it already covers. */
  private flushMessageUpdatesBefore(generation: number | undefined): void {
    if (generation === undefined) {
      return;
    }
    while (
      this.pendingMessageUpdates.length > 0 &&
      this.pendingMessageUpdates[0].update.generation <= generation
    ) {
      const entry = this.pendingMessageUpdates.shift()!;
      if (entry.update.generation < generation) {
        this.emitMessageUpdate(entry);
      }
    }
  }

  private flushMessageUpdates(): void {
    while (this.pendingMessageUpdates.length > 0) {
      this.emitMessageUpdate(this.pendingMessageUpdates.shift()!);
    }
    this.eventInFlight = false;
  }

  /** Unset when push notifications are off, or when the payload can't be copied (logged). */
  private pushPayload(
    item: DrainItem,
    scope: ExecutionScope
  ): { streamResponse: StreamResponse; task?: Task } | undefined {
    if (!this.dependencies.sendPushNotification) {
      return undefined;
    }
    try {
      const streamResponse = toClonedStreamResponse(item);
      if (scope.pushConfig && streamResponse.payload?.$case === 'task') {
        applyHistoryLengthSemantics(streamResponse.payload.value, scope.pushConfig);
      }
      return {
        streamResponse,
        task: item.currentTask ? structuredClone(item.currentTask) : undefined,
      };
    } catch (copyError) {
      console.error(`Error sending push notification: ${copyError}`);
      return undefined;
    }
  }

  private async push(
    scope: ExecutionScope,
    payload: { streamResponse: StreamResponse; task?: Task }
  ): Promise<void> {
    try {
      await this.dependencies.sendPushNotification?.(
        scope.callContext,
        payload.streamResponse,
        payload.task
      );
    } catch (pushError) {
      console.error(`Error sending push notification: ${pushError}`);
    }
  }

  /**
   * Reports a failed event to the subscribers whose slice includes it. When
   * the turn it belongs to has no caller waiting, also saves a FAILED status,
   * so the task does not stay in progress with nothing running.
   */
  private async fail(
    index: number,
    scope: ExecutionScope,
    processingError: unknown
  ): Promise<void> {
    console.error(`Event processing loop failed for task ${this.taskId}:`, processingError);
    this.trailingFailure = { index, cause: processingError };
    this.failures.push(this.trailingFailure);
    // Decide first: a subscriber leaves its scope when it receives the error.
    const unattended = scope.owner !== undefined && !scope.owner.callerAttached;
    for (const [subscriber, firstIndex] of [...this.subscribers]) {
      if (index >= firstIndex) {
        subscriber.onError(processingError);
      }
    }
    if (unattended) {
      await this.persistFailedStatus(scope, processingError);
    }
  }

  private async persistFailedStatus(
    scope: ExecutionScope,
    processingError: unknown
  ): Promise<void> {
    const currentTask = scope.resultManager.getCurrentTask();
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
      await scope.resultManager.processEvent(AgentEvent.statusUpdate(statusUpdateFailed));
    } catch (persistError) {
      console.error(
        `Event processing loop failed for task ${this.taskId}: ${(persistError instanceof Error && persistError.message) || 'Unknown error'}`
      );
    }
  }

  private retire(): void {
    if (this.retired) {
      return;
    }
    this.retired = true;
    this.detachFromBus();
    this.inbox.length = 0;
    this.wake();
  }

  private detachFromBus(): void {
    this.eventBus.off('event', this.handleEvent);
    this.eventBus.off('finished', this.handleBusFinished);
  }

  private wake(): void {
    const wakeRun = this.wakeRun;
    this.wakeRun = undefined;
    wakeRun?.();
  }
}
