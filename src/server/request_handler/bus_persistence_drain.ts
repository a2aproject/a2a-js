import { Message, Task, TaskState, TaskStatusUpdateEvent, Role } from '../../index.js';
import type { SendMessageConfiguration, StreamResponse } from '../../index.js';
import {
  AgentExecutionEvent,
  AgentEvent,
  assertUnreachableEvent,
  ExecutionEventBus,
} from '../events/execution_event_bus.js';
import { ExecutionEventQueue } from '../events/execution_event_queue.js';
import { ResultManager } from '../result_manager.js';
import { TaskStore } from '../store.js';
import { ServerCallContext } from '../context.js';
import {
  INPUT_REQUIRED_STATE_LIST,
  TERMINAL_STATE_LIST,
  applyHistoryLengthSemantics,
} from '../utils.js';
import type { PluginManager } from '../../plugins/types.js';

/**
 * Maps a stamped {@link StampedDrainItem} to a deep-cloned `StreamResponse`
 * so push senders and sibling subscribers cannot mutate shared state.
 */
export function toClonedStreamResponse(item: StampedDrainItem): StreamResponse {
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

export interface StampedDrainItem {
  publishedEvent: AgentExecutionEvent;
  stampedEvent: AgentExecutionEvent;
  currentTask: Task | undefined;
}

export interface DrainSubscriber {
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

export interface BusPersistenceDrainOptions {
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
export class BusPersistenceDrain {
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
      this.retire();
    }
  }

  /** Stops taking events and removes the drain from the registry, so new requests start another. */
  private retire(): void {
    this.retiring = true;
    this.finished = true;
    if (this.activeDrains.get(this.eventBus) === this) {
      this.activeDrains.delete(this.eventBus);
    }
    this.eventBus.off('event', this.handlePublishedEvent);
    this.eventQueue.stop();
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
      // Follow-ups arriving while FAILED is saved start a fresh drain instead of joining this one.
      this.retiring = true;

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
      this.retire();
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
