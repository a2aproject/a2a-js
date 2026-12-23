import { Task, ListTasksRequest, ListTasksResponse, TaskState } from '../index.js';
import { ServerCallContext } from './context.js';
import { DEFAULT_PAGE_SIZE } from '../constants.js';
import { OwnerResolver, resolveUserScope } from './owner_resolver.js';
import { decodePageToken, encodePageToken, ScopedStore } from './utils.js';

/**
 * Interface for task storage providers. Implementations SHOULD use
 * `context.tenant` (when present) and the authenticated caller's identity
 * to scope data access so that each authenticated client only sees its
 * own tasks.
 *
 * The built-in {@link InMemoryTaskStore} uses an {@link OwnerResolver}
 * (defaulting to {@link resolveUserScope}) to derive the owner from
 * `context.user`.
 */
export interface TaskStore {
  /**
   * Saves a task, overwriting any existing entry with the same ID. Must
   * persist every field, including `generation`, which the server advances
   * from the loaded value on each save.
   * @param task The task to save.
   * @param context The context of the current call. Use `context.tenant`
   *   for tenant-scoped storage and `context.user` for owner scoping.
   */
  save(task: Task, context: ServerCallContext): Promise<void>;

  /**
   * Loads a task by ID, or `undefined` if not found / not accessible.
   * @param taskId The ID of the task to load.
   * @param context The context of the current call. Use `context.tenant`
   *   for tenant-scoped lookups and `context.user` for owner scoping.
   */
  load(taskId: string, context: ServerCallContext): Promise<Task | undefined>;

  /**
   * Lists tasks visible to the authenticated caller, with filtering and pagination.
   * @param params Filtering and pagination parameters.
   * @param context The context of the current call. Use `context.tenant`
   *   for tenant-scoped listing and `context.user` for owner scoping.
   */
  list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse>;

  /**
   * Optional. Saves `task` only if the stored task's `generation` still
   * equals `expectedGeneration`, and returns whether it did. A stored task
   * with no `generation` counts as 0. A task that isn't stored never
   * matches, so this method never creates one.
   *
   * The handler uses it for `SendMessageConfiguration.ifGenerationMatch`.
   * Without it, the check holds only within one server process, so a store
   * shared by several processes should implement it.
   */
  saveIfGenerationMatches?(
    task: Task,
    expectedGeneration: number,
    context: ServerCallContext
  ): Promise<boolean>;
}

// Use UTC with a fixed-width fraction so offsets and precision do not affect ordering.
function timestampKey(timestamp: string | undefined): string {
  if (!timestamp) return '';
  const millis = Date.parse(timestamp);
  if (Number.isNaN(millis)) return '';
  // Date retains only milliseconds. Preserve the remaining protobuf nanoseconds.
  const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? '';
  return new Date(millis).toISOString().slice(0, -1) + fraction.slice(3, 9).padEnd(6, '0');
}

/**
 * In-memory {@link TaskStore} backed by a triple-nested Map
 * (tenant -> owner -> taskId -> Task). Owner identity comes from an
 * {@link OwnerResolver} (defaulting to {@link resolveUserScope}).
 */
export class InMemoryTaskStore implements TaskStore {
  private readonly _scopedStore: ScopedStore<Task>;

  constructor(ownerResolver: OwnerResolver = resolveUserScope) {
    this._scopedStore = new ScopedStore<Task>(ownerResolver);
  }

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    const entry = this._scopedStore.getBucket(context)?.get(taskId);
    // Return deep copies so callers can't mutate our internal state.
    return entry ? structuredClone(entry) : undefined;
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    // Store deep copies so caller-side mutation can't drift our state.
    this._scopedStore.getOrCreateBucket(context).set(task.id, structuredClone(task));
  }

  async saveIfGenerationMatches(
    task: Task,
    expectedGeneration: number,
    context: ServerCallContext
  ): Promise<boolean> {
    // No await between the read and the write, so nothing can interleave.
    const stored = this._scopedStore.getBucket(context)?.get(task.id);
    if (!stored || (stored.generation ?? 0) !== expectedGeneration) {
      return false;
    }
    this._scopedStore.getOrCreateBucket(context).set(task.id, structuredClone(task));
    return true;
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    const {
      contextId,
      status,
      pageSize = DEFAULT_PAGE_SIZE,
      pageToken,
      statusTimestampAfter,
      includeArtifacts = false,
    } = params;

    const bucket = this._scopedStore.getBucket(context);
    let tasks = bucket ? Array.from(bucket.values()) : [];

    if (contextId) {
      tasks = tasks.filter((task) => task.contextId === contextId);
    }

    if (status !== undefined && status !== TaskState.TASK_STATE_UNSPECIFIED) {
      tasks = tasks.filter((task) => task.status?.state === status);
    }

    if (statusTimestampAfter) {
      const filterTime = new Date(statusTimestampAfter).getTime();
      tasks = tasks.filter(
        (task) => task.status?.timestamp && new Date(task.status.timestamp).getTime() > filterTime
      );
    }

    // Sort by timestamp descending; break ties by id descending.
    const times = new Map(tasks.map((task) => [task, timestampKey(task.status?.timestamp)]));
    tasks.sort((taskA, taskB) => {
      const timeA = times.get(taskA)!;
      const timeB = times.get(taskB)!;
      if (timeB !== timeA) {
        return timeB > timeA ? 1 : -1;
      }
      return taskB.id.localeCompare(taskA.id);
    });

    const totalSize = tasks.length;

    if (pageToken) {
      const cursor = decodePageToken(pageToken);

      const cursorIndex = tasks.findIndex(
        (task) => (task.status?.timestamp || '') === cursor.timestamp && task.id === cursor.id
      );

      if (cursorIndex !== -1) {
        tasks = tasks.slice(cursorIndex + 1);
      } else {
        // The cursor task may have been deleted between calls.
        tasks = [];
      }
    }

    const paginatedTasks = tasks.slice(0, pageSize);

    const resultTasks = paginatedTasks.map((task) => {
      const taskCopy = structuredClone(task);
      if (!includeArtifacts) {
        taskCopy.artifacts = [];
      }
      return taskCopy;
    });

    let nextPageToken = '';
    if (paginatedTasks.length > 0 && tasks.length > paginatedTasks.length) {
      const lastTask = paginatedTasks[paginatedTasks.length - 1];
      nextPageToken = encodePageToken(lastTask.status?.timestamp || '', lastTask.id);
    }

    return {
      tasks: resultTasks,
      nextPageToken,
      pageSize,
      totalSize,
    };
  }
}
