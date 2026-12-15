import { Message, Task, TaskState, TaskStatusUpdateEvent, Role } from '../../index.js';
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
  /** A status or artifact update that was dropped without being saved. */
  ignored: boolean;
  /** A later request joined while this event was waiting to be saved. */
  hasFollowUp: boolean;
}

export interface DrainSubscriber {
  onEvent(item: DrainItem): void;
  /** Processing an event in this subscriber's slice failed. */
  onError(error: unknown): void;
  /** The drain stopped; nothing more will be delivered. */
  onFinish(): void;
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
   * Withdraws a join that published nothing, such as a cancel the executor
   * refused. With `keepIfAlone`, a request alone on the drain stays, so the
   * drain still saves what a running execution publishes next.
   */
  abandon(keepIfAlone?: boolean): void;
  /** Resolves when the drain stops; rejects if one of this request's events failed to save. */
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
      abandon: (keepIfAlone) => joinedDrain.abandonScope(scope, keepIfAlone),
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
}

function isTerminalUpdate(event: AgentExecutionEvent, ignored: boolean): boolean {
  return (
    !ignored &&
    event.kind === 'statusUpdate' &&
    event.data.status !== undefined &&
    TERMINAL_STATE_LIST.includes(event.data.status.state)
  );
}

function isIgnoredUpdate(published: AgentExecutionEvent, stamped: AgentExecutionEvent): boolean {
  return (
    (published.kind === 'statusUpdate' || published.kind === 'artifactUpdate') &&
    stamped === published
  );
}

/**
 * Saves a bus's events in publish order, once each, and delivers every saved
 * event to the subscribers whose slice includes it. Each request that joins
 * adds a scope, so its events are saved and pushed in its own context.
 *
 * The drain stops at a Message, a terminal status or INPUT_REQUIRED, unless a
 * request joined after that event was published; the events after it then
 * belong to that request. It also stops once the bus finishes.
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
  /** Each subscriber with the index of the first event it receives. */
  private readonly subscribers = new Map<DrainSubscriber, number>();
  private readonly settled: Promise<void>;
  private publishedCount = 0;
  private dispatchedCount = 0;
  private lastJoinIndex = 0;
  /** Index of the last turn-ending event processed; -1 before any. */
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
    };
    this.scopes.push(scope);
    this.lastJoinIndex = scope.fromIndex;
    return scope;
  }

  subscribe(subscriber: DrainSubscriber, firstIndex: number): () => void {
    this.subscribers.set(subscriber, firstIndex);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  abandonScope(scope: ExecutionScope, keepIfAlone = false): void {
    // Once something was published, the scope's context applies to it.
    if (this.publishedCount !== scope.fromIndex) {
      return;
    }
    if (keepIfAlone && this.scopes.length === 1) {
      return;
    }
    const position = this.scopes.indexOf(scope);
    if (position !== -1) {
      this.scopes.splice(position, 1);
    }
    this.lastJoinIndex = this.scopes.at(-1)?.fromIndex ?? 0;
    if (this.scopes.length === 0) {
      // Nothing was published, so `run` is idle: finish now, before the caller resumes.
      this.finish();
    } else if (this.lastJoinIndex <= this.lastStopIndex) {
      // The withdrawn scope was the only reason to continue past the last stop event.
      this.retire();
    }
  }

  async wait(scope: ExecutionScope): Promise<void> {
    await this.settled;
    const failure = this.failures.find((failed) => failed.index >= scope.fromIndex);
    if (failure) {
      throw failure.cause;
    }
  }

  private readonly handleEvent = (event: AgentExecutionEvent): void => {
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
        if (index < skipBelow) {
          continue;
        }
        const scope = this.scopeFor(index);

        let stampedEvent: AgentExecutionEvent;
        try {
          stampedEvent = await scope.resultManager.processEvent(event);
        } catch (processingError) {
          await this.fail(index, scope, processingError);
          // Requests that joined after the failed event, even while it was
          // being handled, still get their events processed.
          const nextScope = this.scopes.find((laterScope) => laterScope.fromIndex > index);
          if (!nextScope) {
            break;
          }
          this.lastStopIndex = index;
          skipBelow = nextScope.fromIndex;
          continue;
        }

        const item: DrainItem = {
          index,
          stampedEvent,
          currentTask: scope.resultManager.getCurrentTask(),
          ignored: isIgnoredUpdate(event, stampedEvent),
          hasFollowUp: this.lastJoinIndex > index,
        };
        // Copy the push payload and deliver in the same tick, before the task can change.
        const pushPayload =
          item.ignored || !this.dependencies.sendPushNotification
            ? undefined
            : this.pushPayload(item, scope);
        this.fanOut(item);
        this.dependencies.onSaved(this.eventBus, event, item);
        if (pushPayload) {
          await this.push(scope, pushPayload);
        }
        // Decided after saving, so a request that joined meanwhile lands on this
        // drain. A terminal task takes no more turns, so it always ends the drain.
        if (isStreamStopEvent(event)) {
          this.lastStopIndex = index;
          if (this.lastJoinIndex <= index || isTerminalUpdate(stampedEvent, item.ignored)) {
            break;
          }
        }
      }
    } finally {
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
      this.scopes.shift();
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

  private pushPayload(
    item: DrainItem,
    scope: ExecutionScope
  ): { streamResponse: StreamResponse; task?: Task } {
    const streamResponse = toClonedStreamResponse(item);
    if (scope.pushConfig && streamResponse.payload?.$case === 'task') {
      applyHistoryLengthSemantics(streamResponse.payload.value, scope.pushConfig);
    }
    return {
      streamResponse,
      task: item.currentTask ? structuredClone(item.currentTask) : undefined,
    };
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
   * nobody is told, because the request it belongs to left and no subscriber
   * gets it, saves a FAILED status instead, so the task does not stay in
   * progress unnoticed.
   */
  private async fail(
    index: number,
    scope: ExecutionScope,
    processingError: unknown
  ): Promise<void> {
    console.error(`Event processing loop failed for task ${this.taskId}:`, processingError);
    this.failures.push({ index, cause: processingError });
    // Decide first: a subscriber leaves its scope when it receives the error.
    let notified = scope.callerAttached;
    for (const [subscriber, firstIndex] of [...this.subscribers]) {
      if (index >= firstIndex) {
        subscriber.onError(processingError);
        notified = true;
      }
    }
    if (!notified) {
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
