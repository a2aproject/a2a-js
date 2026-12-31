import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
  Artifact,
  Message,
  Role,
  Task,
  TaskState,
  TaskStatus,
  TaskStatusUpdateEvent,
  TaskArtifactUpdateEvent,
} from '../../src/types/pb/a2a.js';
import { ServerCallContext } from '../../src/server/context.js';
import { ResultManager, withTaskWriteLock } from '../../src/server/result_manager.js';
import { InMemoryTaskStore } from '../../src/server/store.js';
import { AgentEvent } from '../../src/server/events/execution_event_bus.js';
import { sequential, type TaskEventInfo } from '../../src/plugins/index.js';

function createMessage(messageId: string, text: string, role: Role = Role.ROLE_USER): Message {
  return {
    messageId,
    role,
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
  };
}

function createArtifact(artifactId: string, text: string): Artifact {
  return {
    artifactId,
    name: artifactId,
    description: '',
    parts: [
      {
        content: { $case: 'text', value: text },
        mediaType: 'text/plain',
        filename: '',
        metadata: undefined,
      },
    ],
    metadata: {},
    extensions: [],
  };
}

function createTask(id: string, contextId: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    contextId,
    status: {
      state: TaskState.TASK_STATE_SUBMITTED,
      message: undefined,
      timestamp: undefined,
    },
    artifacts: [],
    history: [],
    metadata: {},
    ...overrides,
  };
}

describe('ResultManager.processEvent("task")', () => {
  let store: InMemoryTaskStore;
  let context: ServerCallContext;

  beforeEach(() => {
    store = new InMemoryTaskStore();
    context = new ServerCallContext();
  });

  it('persists the task as-is when no prior state exists', async () => {
    const rm = new ResultManager(store, context);
    const userMsg = createMessage('user-1', 'hello');
    rm.setContext(userMsg);

    const task = createTask('task-1', 'ctx-1');
    await rm.processEvent(AgentEvent.task(task));

    const saved = await store.load('task-1', context);
    expect(saved).toBeDefined();
    expect(saved!.id).toBe('task-1');
    // The latest user message is still injected when missing.
    expect(saved!.history).toHaveLength(1);
    expect(saved!.history![0].messageId).toBe('user-1');
  });

  it('preserves persisted history when the incoming Task event has empty history', async () => {
    // Turn 1: prime the store with a task that already has a multi-message
    // history (the user message and the agent's INPUT_REQUIRED response).
    const turn1Task = createTask('task-multi', 'ctx-multi', {
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
      history: [
        createMessage('user-1', 'first user message'),
        createMessage('agent-1', 'please clarify', Role.ROLE_AGENT),
      ],
    });
    await store.save(turn1Task, context);

    // Turn 2: the executor publishes a fresh Task event with empty history
    // (e.g. a follow-up after INPUT_REQUIRED). Before the merge fix this
    // wholesale-replaced the persisted task and dropped the conversation.
    const rm = new ResultManager(store, context);
    const followUpUserMsg = createMessage('user-2', 'follow up answer');
    rm.setContext(followUpUserMsg);

    const turn2Task = createTask('task-multi', 'ctx-multi', {
      status: {
        state: TaskState.TASK_STATE_WORKING,
        message: undefined,
        timestamp: undefined,
      },
      history: [], // executor doesn't re-send history on follow-up turns.
      artifacts: [],
    });
    await rm.processEvent(AgentEvent.task(turn2Task));

    const saved = await store.load('task-multi', context);
    expect(saved).toBeDefined();
    expect(saved!.status?.state).toBe(TaskState.TASK_STATE_WORKING);

    // History is preserved AND the latest user message is appended/prepended.
    const ids = (saved!.history ?? []).map((m) => m.messageId);
    expect(ids).toContain('user-1');
    expect(ids).toContain('agent-1');
    expect(ids).toContain('user-2');
    expect(saved!.history!.length).toBe(3);
  });

  it('appends new artifacts to persisted artifacts instead of replacing them', async () => {
    const persistedArtifact = createArtifact('artifact-keep', 'keep me');
    const turn1Task = createTask('task-artifacts', 'ctx-art', {
      history: [createMessage('user-1', 'do work')],
      artifacts: [persistedArtifact],
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
    });
    await store.save(turn1Task, context);

    const rm = new ResultManager(store, context);
    const turn2UserMsg = createMessage('user-2', 'continue');
    rm.setContext(turn2UserMsg);

    const newArtifact = createArtifact('artifact-new', 'newly added');
    const turn2Task = createTask('task-artifacts', 'ctx-art', {
      history: [],
      artifacts: [newArtifact],
      status: {
        state: TaskState.TASK_STATE_WORKING,
        message: undefined,
        timestamp: undefined,
      },
    });
    await rm.processEvent(AgentEvent.task(turn2Task));

    const saved = await store.load('task-artifacts', context);
    expect(saved).toBeDefined();
    const artifactIds = (saved!.artifacts ?? []).map((a) => a.artifactId);
    // Persisted artifact survives and the new one is added.
    expect(artifactIds).toEqual(['artifact-keep', 'artifact-new']);
  });

  it('overlays incoming artifact onto persisted one when artifactIds collide', async () => {
    const persistedArtifact = createArtifact('artifact-shared', 'old content');
    const turn1Task = createTask('task-overlap', 'ctx-overlap', {
      artifacts: [persistedArtifact],
      history: [createMessage('user-1', 'go')],
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
    });
    await store.save(turn1Task, context);

    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('user-2', 'more'));

    const updatedArtifact = createArtifact('artifact-shared', 'new content');
    const turn2Task = createTask('task-overlap', 'ctx-overlap', {
      artifacts: [updatedArtifact],
    });
    await rm.processEvent(AgentEvent.task(turn2Task));

    const saved = await store.load('task-overlap', context);
    expect(saved!.artifacts).toHaveLength(1);
    const parts = saved!.artifacts![0].parts;
    expect((parts[0].content as { $case: 'text'; value: string }).value).toBe('new content');
  });

  it('lets the executor override persisted history when it provides a non-empty history', async () => {
    const turn1Task = createTask('task-replace-hist', 'ctx-rh', {
      history: [createMessage('stale-1', 'old')],
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
    });
    await store.save(turn1Task, context);

    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('user-2', 'next'));

    // Executor explicitly publishes a history list; this is
    // authoritative, so we should NOT keep the persisted history.
    const turn2Task = createTask('task-replace-hist', 'ctx-rh', {
      history: [createMessage('fresh-1', 'agent rewrote history', Role.ROLE_AGENT)],
    });
    await rm.processEvent(AgentEvent.task(turn2Task));

    const saved = await store.load('task-replace-hist', context);
    const ids = (saved!.history ?? []).map((m) => m.messageId);
    expect(ids).toContain('fresh-1');
    expect(ids).not.toContain('stale-1');
    // Latest user message is still added if missing.
    expect(ids).toContain('user-2');
  });

  it('merges metadata, with incoming Task event values winning on key collisions', async () => {
    const turn1Task = createTask('task-meta', 'ctx-meta', {
      metadata: { keep: 'persisted', shared: 'old' },
      history: [createMessage('user-1', 'hi')],
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
    });
    await store.save(turn1Task, context);

    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('user-2', 'again'));

    const turn2Task = createTask('task-meta', 'ctx-meta', {
      metadata: { shared: 'new', extra: 'added' },
    });
    await rm.processEvent(AgentEvent.task(turn2Task));

    const saved = await store.load('task-meta', context);
    expect(saved!.metadata).toEqual({
      keep: 'persisted',
      shared: 'new',
      extra: 'added',
    });
  });

  it('multi-turn scenario: turn-1 sets history, turn-2 preserves history and adds artifacts', async () => {
    const contextId = 'ctx-multi-turn';
    const taskId = 'task-multi-turn';

    // ---- Turn 1: user asks, agent enters INPUT_REQUIRED ----
    const turn1Rm = new ResultManager(store, context);
    const turn1UserMsg = createMessage('user-1', 'tell me a movie');
    turn1Rm.setContext(turn1UserMsg);

    await turn1Rm.processEvent(
      AgentEvent.task(
        createTask(taskId, contextId, {
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
        })
      )
    );

    await turn1Rm.processEvent(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          timestamp: undefined,
          message: {
            ...createMessage('agent-1', 'which genre?', Role.ROLE_AGENT),
            taskId,
            contextId,
          },
        },
        metadata: {},
      })
    );

    const afterTurn1 = await store.load(taskId, context);
    expect(afterTurn1!.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect((afterTurn1!.history ?? []).map((m) => m.messageId)).toEqual(['user-1', 'agent-1']);

    // ---- Turn 2: fresh ResultManager (simulating a follow-up request); the
    // executor re-publishes a Task event with empty history. ----
    const turn2Rm = new ResultManager(store, context);
    const turn2UserMsg = createMessage('user-2', 'sci-fi');
    turn2Rm.setContext(turn2UserMsg);

    await turn2Rm.processEvent(
      AgentEvent.task(
        createTask(taskId, contextId, {
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
          history: [], // executor does not re-send history.
          artifacts: [],
        })
      )
    );

    // The agent then produces an artifact and completes the task.
    await turn2Rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: createArtifact('movie-rec', 'Blade Runner'),
        append: false,
        lastChunk: true,
        metadata: {},
      })
    );

    await turn2Rm.processEvent(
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

    const finalTask = await store.load(taskId, context);
    expect(finalTask).toBeDefined();
    expect(finalTask!.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    // Conversation history from turn 1 is preserved AND the turn-2 user
    // message is included.
    const finalIds = (finalTask!.history ?? []).map((m) => m.messageId);
    expect(finalIds).toContain('user-1');
    expect(finalIds).toContain('agent-1');
    expect(finalIds).toContain('user-2');

    // The new artifact landed without clobbering anything.
    expect(finalTask!.artifacts).toHaveLength(1);
    expect(finalTask!.artifacts![0].artifactId).toBe('movie-rec');
  });

  it('re-loads from the store when the cached task id differs from the incoming Task event', async () => {
    // Silence the expected mid-stream-switch warn from `lastSeenTaskId`
    // tracking; the dedicated "warns" test below verifies it fires.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Prime the store with two distinct tasks.
    const taskA = createTask('task-A', 'ctx-A', {
      history: [createMessage('a-user-1', 'A first')],
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
    });
    const taskB = createTask('task-B', 'ctx-B', {
      history: [createMessage('b-user-1', 'B first')],
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: undefined,
        timestamp: undefined,
      },
    });
    await store.save(taskA, context);
    await store.save(taskB, context);

    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('a-user-2', 'A second'));

    // First publish a Task event for task-A so the ResultManager has a
    // cached `currentTask` from a prior event.
    await rm.processEvent(
      AgentEvent.task(
        createTask('task-A', 'ctx-A', {
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
        })
      )
    );
    expect(rm.getCurrentTask()?.id).toBe('task-A');

    // Now publish a Task event for task-B with empty history. Under the
    // always-reload-inside-lock semantics, this must load task-B fresh
    // from the store (not merge against the stale task-A cache) so
    // task-B's history is preserved.
    rm.setContext(createMessage('b-user-2', 'B second'));
    await rm.processEvent(
      AgentEvent.task(
        createTask('task-B', 'ctx-B', {
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
        })
      )
    );

    const finalB = await store.load('task-B', context);
    const finalBIds = (finalB!.history ?? []).map((m) => m.messageId);
    expect(finalBIds).toContain('b-user-1'); // history preserved across reload
    expect(finalBIds).toContain('b-user-2');
    // task-A's persisted state should not have been touched by the task-B
    // event. The latest user message is prepended by ResultManager when
    // missing from history.
    const finalA = await store.load('task-A', context);
    const finalAIds = (finalA!.history ?? []).map((m) => m.messageId);
    expect(finalAIds).toContain('a-user-1');
    expect(finalAIds).toContain('a-user-2');
    expect(finalAIds).toHaveLength(2);

    warnSpy.mockRestore();
  });

  it('isolates persisted state from later mutation of the incoming Task event payload', async () => {
    const rm = new ResultManager(store, context);
    const userMsg = createMessage('user-1', 'hi');
    rm.setContext(userMsg);

    const sharedArtifact = createArtifact('art-1', 'original content');
    const taskEvent = createTask('task-mutate', 'ctx-mutate', {
      artifacts: [sharedArtifact],
      metadata: { agentVersion: 'v1' },
    });
    await rm.processEvent(AgentEvent.task(taskEvent));

    // Mutate the originals after publication; the persisted task must not
    // observe these changes.
    sharedArtifact.name = 'mutated-name';
    sharedArtifact.parts[0].content = { $case: 'text', value: 'mutated content' };
    (taskEvent.metadata as Record<string, string>).agentVersion = 'v999';
    taskEvent.history = [createMessage('injected', 'should not appear')];

    const saved = await store.load('task-mutate', context);
    expect(saved!.artifacts![0].name).toBe('art-1');
    expect((saved!.artifacts![0].parts[0].content as { $case: 'text'; value: string }).value).toBe(
      'original content'
    );
    expect((saved!.metadata as Record<string, string>).agentVersion).toBe('v1');
    // The injected history entry must not have leaked into our stored task.
    expect((saved!.history ?? []).map((m) => m.messageId)).not.toContain('injected');
  });

  it('isolates persisted state from later mutation of incoming status / artifact event payloads', async () => {
    const taskId = 'task-mutate-updates';
    const contextId = 'ctx-mutate-updates';

    // Seed with a base task.
    await store.save(
      createTask(taskId, contextId, {
        history: [createMessage('user-1', 'go')],
        status: {
          state: TaskState.TASK_STATE_SUBMITTED,
          message: undefined,
          timestamp: undefined,
        },
      }),
      context
    );

    const rm = new ResultManager(store, context);

    // Status update with a message — mutate the original after delivery.
    const statusMessage = createMessage('agent-1', 'thinking', Role.ROLE_AGENT);
    const statusEvent: TaskStatusUpdateEvent = {
      taskId,
      contextId,
      status: {
        state: TaskState.TASK_STATE_WORKING,
        timestamp: undefined,
        message: statusMessage,
      },
      metadata: {},
    };
    await rm.processEvent(AgentEvent.statusUpdate(statusEvent));
    statusMessage.parts[0].content = { $case: 'text', value: 'mutated' };
    statusEvent.status.state = TaskState.TASK_STATE_FAILED;

    let snapshot = await store.load(taskId, context);
    expect(snapshot!.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    const persistedAgentMsg = snapshot!.history!.find((m) => m.messageId === 'agent-1')!;
    expect((persistedAgentMsg.parts[0].content as { $case: 'text'; value: string }).value).toBe(
      'thinking'
    );

    // Artifact update — mutate after delivery and verify persisted artifact
    // is unchanged.
    const artifact = createArtifact('art-x', 'original');
    await rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact,
        append: false,
        lastChunk: true,
        metadata: {},
      })
    );
    artifact.parts[0].content = { $case: 'text', value: 'mutated artifact' };
    artifact.name = 'mutated';

    snapshot = await store.load(taskId, context);
    expect(snapshot!.artifacts![0].name).toBe('art-x');
    expect(
      (snapshot!.artifacts![0].parts[0].content as { $case: 'text'; value: string }).value
    ).toBe('original');
  });

  it('should merge status update metadata into the task, with incoming values winning on key collisions', async () => {
    const taskId = 'task-status-meta';
    const contextId = 'ctx-status-meta';
    await store.save(
      createTask(taskId, contextId, {
        metadata: { keep: 'persisted', shared: 'old' },
      }),
      context
    );

    const rm = new ResultManager(store, context);
    await rm.processEvent(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: undefined,
          timestamp: undefined,
        },
        metadata: { shared: 'new', extra: 'added' },
      })
    );

    const saved = await store.load(taskId, context);
    expect(saved!.metadata).toEqual({
      keep: 'persisted',
      shared: 'new',
      extra: 'added',
    });
  });

  it('should merge artifact update event metadata into the task while persisting artifact metadata as-is', async () => {
    const taskId = 'task-artifact-meta';
    const contextId = 'ctx-artifact-meta';
    await store.save(
      createTask(taskId, contextId, {
        metadata: { keep: 'persisted', shared: 'old' },
      }),
      context
    );

    const artifact = createArtifact('art-meta', 'body');
    artifact.metadata = { artifactOnly: 'value' };

    const rm = new ResultManager(store, context);
    await rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact,
        append: false,
        lastChunk: true,
        metadata: { shared: 'new', extra: 'added' },
      })
    );

    const saved = await store.load(taskId, context);
    // Event-level metadata is merged into the task; incoming wins.
    expect(saved!.metadata).toEqual({
      keep: 'persisted',
      shared: 'new',
      extra: 'added',
    });
    // The artifact's own metadata is persisted 1:1, not merged into the task.
    expect(saved!.artifacts![0].metadata).toEqual({ artifactOnly: 'value' });
  });
});

describe('concurrent ResultManagers on the same taskId', () => {
  let store: InMemoryTaskStore;
  let context: ServerCallContext;

  beforeEach(() => {
    store = new InMemoryTaskStore();
    context = new ServerCallContext();
  });

  it('serializes concurrent Task event writes from two RMs without losing user messages', async () => {
    // Pre-seed an INPUT_REQUIRED task — the common AUTH_REQUIRED-style
    // setup where two RMs (background drain + follow-up sendMessage) end
    // up racing on the same row.
    const taskId = 'task-concurrent-1';
    const contextId = 'ctx-concurrent-1';
    await store.save(
      createTask(taskId, contextId, {
        history: [createMessage('seed-1', 'seed')],
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
      }),
      context
    );

    const rmA = new ResultManager(store, context);
    rmA.setContext(createMessage('user-A', 'from A'));
    const rmB = new ResultManager(store, context);
    rmB.setContext(createMessage('user-B', 'from B'));

    const taskEvent = createTask(taskId, contextId, {
      status: {
        state: TaskState.TASK_STATE_WORKING,
        message: undefined,
        timestamp: undefined,
      },
      history: [],
    });

    // Fire both concurrently. Without the lock, one RM's load happens
    // before the other's save, and the second merge clobbers the first
    // sibling's user message.
    await Promise.all([
      rmA.processEvent(AgentEvent.task(structuredClone(taskEvent))),
      rmB.processEvent(AgentEvent.task(structuredClone(taskEvent))),
    ]);

    const final = await store.load(taskId, context);
    const ids = (final!.history ?? []).map((m) => m.messageId);
    expect(ids).toContain('seed-1');
    expect(ids).toContain('user-A');
    expect(ids).toContain('user-B');
  });

  it('serializes interleaved status + artifact updates from two RMs', async () => {
    const taskId = 'task-concurrent-2';
    const contextId = 'ctx-concurrent-2';
    await store.save(
      createTask(taskId, contextId, {
        history: [createMessage('user-1', 'go')],
        status: {
          state: TaskState.TASK_STATE_SUBMITTED,
          message: undefined,
          timestamp: undefined,
        },
      }),
      context
    );

    const rmA = new ResultManager(store, context);
    const rmB = new ResultManager(store, context);

    await Promise.all([
      rmA.processEvent(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: createArtifact('art-A', 'from A'),
          append: false,
          lastChunk: true,
          metadata: {},
        })
      ),
      rmB.processEvent(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            timestamp: undefined,
            message: createMessage('agent-B', 'from B', Role.ROLE_AGENT),
          },
          metadata: {},
        })
      ),
    ]);

    const final = await store.load(taskId, context);
    // Both writes survived: the artifact from RM-A and the agent message
    // from RM-B's status update. Without the lock, one of the two would
    // have been overwritten by the other's save.
    expect(final!.artifacts?.map((a) => a.artifactId)).toContain('art-A');
    expect(final!.history?.map((m) => m.messageId)).toContain('agent-B');
  });

  it('end-to-end: background drain + follow-up sendMessage preserve combined state', async () => {
    // Models the AUTH_REQUIRED scenario: the original blocking call's RM is still draining events
    // in the background while the credential-injecting follow-up
    // sendMessage spins up its own RM. Both run against the same bus and
    // the same TaskStore row.
    const taskId = 'task-concurrent-3';
    const contextId = 'ctx-concurrent-3';

    // Turn 1: initial sendMessage reaches AUTH_REQUIRED.
    const rmTurn1 = new ResultManager(store, context);
    rmTurn1.setContext(createMessage('user-1', 'turn 1'));
    await rmTurn1.processEvent(
      AgentEvent.task(
        createTask(taskId, contextId, {
          status: {
            state: TaskState.TASK_STATE_AUTH_REQUIRED,
            message: undefined,
            timestamp: undefined,
          },
        })
      )
    );

    // Background drain (rmTurn1 is still alive) interleaves with a new
    // rmTurn2 from the credential-injecting follow-up sendMessage.
    const rmTurn2 = new ResultManager(store, context);
    rmTurn2.setContext(createMessage('user-2', 'with credential'));

    await Promise.all([
      // Background drain sees a working statusUpdate.
      rmTurn1.processEvent(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            timestamp: undefined,
            message: createMessage('agent-1', 'resumed', Role.ROLE_AGENT),
          },
          metadata: {},
        })
      ),
      // Follow-up sendMessage's RM publishes its own task event.
      rmTurn2.processEvent(
        AgentEvent.task(
          createTask(taskId, contextId, {
            status: {
              state: TaskState.TASK_STATE_WORKING,
              message: undefined,
              timestamp: undefined,
            },
          })
        )
      ),
      // Background drain then sees an artifact.
      rmTurn1.processEvent(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: createArtifact('art-result', 'final answer'),
          append: false,
          lastChunk: true,
          metadata: {},
        })
      ),
    ]);

    const final = await store.load(taskId, context);
    const ids = (final!.history ?? []).map((m) => m.messageId);
    expect(ids).toContain('user-1');
    expect(ids).toContain('user-2');
    expect(ids).toContain('agent-1');
    expect(final!.artifacts?.map((a) => a.artifactId)).toContain('art-result');
  });

  it('warns when an executor publishes events for a different taskId on the same RM', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('user-1', 'hi'));
    await rm.processEvent(AgentEvent.task(createTask('task-X', 'ctx-X')));
    await rm.processEvent(AgentEvent.task(createTask('task-Y', 'ctx-Y')));

    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/switched tasks mid-stream/));
    warnSpy.mockRestore();
  });

  it('does not deadlock if a sibling RM throws inside the lock', async () => {
    const taskId = 'task-concurrent-throw';
    const contextId = 'ctx-concurrent-throw';
    await store.save(
      createTask(taskId, contextId, {
        history: [createMessage('user-1', 'go')],
      }),
      context
    );

    // Stub a TaskStore that throws once on save, then succeeds, so the
    // first RM's processEvent rejects under the lock.
    let saveAttempt = 0;
    const flakyStore: InMemoryTaskStore = Object.create(store) as InMemoryTaskStore;
    flakyStore.save = async (task, ctx) => {
      saveAttempt++;
      if (saveAttempt === 1) {
        throw new Error('boom');
      }
      return store.save(task, ctx);
    };
    flakyStore.load = (id, ctx) => store.load(id, ctx);

    const rmA = new ResultManager(flakyStore, context);
    rmA.setContext(createMessage('user-A', 'from A'));
    const rmB = new ResultManager(flakyStore, context);
    rmB.setContext(createMessage('user-B', 'from B'));

    const taskEvent = createTask(taskId, contextId, {
      status: {
        state: TaskState.TASK_STATE_WORKING,
        message: undefined,
        timestamp: undefined,
      },
    });

    const results = await Promise.allSettled([
      rmA.processEvent(AgentEvent.task(structuredClone(taskEvent))),
      rmB.processEvent(AgentEvent.task(structuredClone(taskEvent))),
    ]);

    // One should have rejected (the flaky save), the other should have
    // succeeded — the lock chain must not deadlock or swallow the
    // success.
    const rejected = results.filter((r) => r.status === 'rejected');
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(rejected).toHaveLength(1);
    expect(fulfilled).toHaveLength(1);
  });

  it('does not serialize writes across tenants that happen to share a taskId', async () => {
    // Two tenants with the same `taskId` MUST NOT block each other. The
    // lock key is keyed by (tenant, owner, taskId) so different tenants
    // get independent chains. Verify this by holding tenant-A's lock
    // open and asserting tenant-B's write still completes promptly.
    const taskId = 'shared-task-id';
    const contextId = 'ctx';
    const ctxA = new ServerCallContext({ tenant: 'tenant-A' });
    const ctxB = new ServerCallContext({ tenant: 'tenant-B' });

    // Use a single store but with tenant-scoped isolation.
    await store.save(
      createTask(taskId, contextId, {
        history: [createMessage('A-seed', 'A seed')],
      }),
      ctxA
    );
    await store.save(
      createTask(taskId, contextId, {
        history: [createMessage('B-seed', 'B seed')],
      }),
      ctxB
    );

    // Build a slow store wrapper for tenant-A that holds save() open
    // until we release a gate. Tenant-B uses the unblocked store
    // directly.
    let releaseAGate!: () => void;
    const aGate = new Promise<void>((r) => (releaseAGate = r));
    const slowStoreA: InMemoryTaskStore = Object.create(store) as InMemoryTaskStore;
    slowStoreA.save = async (task, ctx) => {
      await aGate;
      return store.save(task, ctx);
    };
    slowStoreA.load = (id, ctx) => store.load(id, ctx);

    const rmA = new ResultManager(slowStoreA, ctxA);
    rmA.setContext(createMessage('A-user', 'A user'));
    const rmB = new ResultManager(store, ctxB);
    rmB.setContext(createMessage('B-user', 'B user'));

    // Fire tenant-A first; it will block at the gated save.
    const aPromise = rmA.processEvent(AgentEvent.task(createTask(taskId, contextId)));
    // Tenant-B's write must NOT wait on tenant-A's lock. Use a small
    // timeout via Promise.race to assert B completes without A.
    const bPromise = rmB.processEvent(AgentEvent.task(createTask(taskId, contextId)));
    const bResult = await Promise.race([
      bPromise.then(() => 'B-done' as const),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 50)),
    ]);
    expect(bResult).toBe('B-done');

    // Release tenant-A and let it finish.
    releaseAGate();
    await aPromise;

    // Both tenants ended up with their own histories preserved.
    const finalA = await store.load(taskId, ctxA);
    const finalB = await store.load(taskId, ctxB);
    expect((finalA!.history ?? []).map((m) => m.messageId)).toContain('A-seed');
    expect((finalA!.history ?? []).map((m) => m.messageId)).toContain('A-user');
    expect((finalB!.history ?? []).map((m) => m.messageId)).toContain('B-seed');
    expect((finalB!.history ?? []).map((m) => m.messageId)).toContain('B-user');
    // Cross-contamination check: A's user message must not appear in B
    // and vice versa.
    expect((finalA!.history ?? []).map((m) => m.messageId)).not.toContain('B-user');
    expect((finalB!.history ?? []).map((m) => m.messageId)).not.toContain('A-user');
  });

  describe('terminal-state guard', () => {
    it('ignores a status update that would roll a terminal task back to a non-terminal state', async () => {
      const taskId = 'task-terminal-immutable';
      const contextId = 'ctx-terminal-immutable';
      await store.save(
        createTask(taskId, contextId, {
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
        }),
        context
      );

      const rm = new ResultManager(store, context);
      await rm.processEvent(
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

      const stored = await store.load(taskId, context);
      expect(stored!.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    });

    it('ignores a status update that would switch a terminal task to a different terminal state', async () => {
      const taskId = 'task-terminal-switch';
      const contextId = 'ctx-terminal-switch';
      await store.save(
        createTask(taskId, contextId, {
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
        }),
        context
      );

      const rm = new ResultManager(store, context);
      await rm.processEvent(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_CANCELED,
            message: undefined,
            timestamp: undefined,
          },
          metadata: {},
        })
      );

      const stored = await store.load(taskId, context);
      expect(stored!.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    });

    it('still applies a same-state terminal status update (e.g. the final message)', async () => {
      const taskId = 'task-terminal-samestate';
      const contextId = 'ctx-terminal-samestate';
      await store.save(
        createTask(taskId, contextId, {
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
        }),
        context
      );

      const finalMessage = createMessage('final-1', 'done', Role.ROLE_AGENT);
      const rm = new ResultManager(store, context);
      await rm.processEvent(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: finalMessage,
            timestamp: undefined,
          },
          metadata: {},
        })
      );

      const stored = await store.load(taskId, context);
      expect(stored!.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(stored!.history?.map((m) => m.messageId)).toContain('final-1');
    });
  });
});

describe('ResultManager generation', () => {
  let store: InMemoryTaskStore;
  const context = new ServerCallContext();
  const working: TaskStatus = {
    state: TaskState.TASK_STATE_WORKING,
    message: undefined,
    timestamp: undefined,
  };

  beforeEach(() => {
    store = new InMemoryTaskStore();
  });

  it('starts at 1 and returns a stamped copy per persisted event without mutating input', async () => {
    const rm = new ResultManager(store, context);
    // An executor-supplied generation is overwritten on the returned copy: the server owns it.
    const task = createTask('task-1', 'ctx-1', { generation: 99 });
    const statusUpdate: TaskStatusUpdateEvent = {
      taskId: 'task-1',
      contextId: 'ctx-1',
      status: working,
      metadata: {},
    };
    const artifactUpdate: TaskArtifactUpdateEvent = {
      taskId: 'task-1',
      contextId: 'ctx-1',
      artifact: createArtifact('a-1', 'x'),
      append: false,
      lastChunk: true,
      metadata: {},
    };

    const publishedTask = AgentEvent.task(task);
    const publishedStatus = AgentEvent.statusUpdate(statusUpdate);
    const publishedArtifact = AgentEvent.artifactUpdate(artifactUpdate);

    const stampedTask = await rm.processEvent(publishedTask);
    const stampedStatus = await rm.processEvent(publishedStatus);
    const stampedArtifact = await rm.processEvent(publishedArtifact);

    expect(
      [stampedTask, stampedStatus, stampedArtifact].map((event) =>
        event.kind === 'message' ? undefined : event.data.generation
      )
    ).toEqual([1, 2, 3]);
    // Both the wrappers and their payloads shared on the bus must stay untouched.
    expect(publishedTask.data).toBe(task);
    expect(publishedStatus.data).toBe(statusUpdate);
    expect(publishedArtifact.data).toBe(artifactUpdate);
    expect(task.generation).toBe(99);
    expect(statusUpdate.generation).toBeUndefined();
    expect(artifactUpdate.generation).toBeUndefined();
    expect((await store.load('task-1', context))!.generation).toBe(3);
  });

  it('continues from the stored generation on a later task event', async () => {
    await store.save(createTask('task-1', 'ctx-1', { generation: 4 }), context);
    const task = createTask('task-1', 'ctx-1', { status: working });

    const stamped = await new ResultManager(store, context).processEvent(AgentEvent.task(task));

    expect(stamped.kind === 'task' ? stamped.data.generation : undefined).toBe(5);
    expect(task.generation).toBeUndefined();
  });

  it('does not advance for a status update ignored for a terminal task', async () => {
    await store.save(
      createTask('task-1', 'ctx-1', {
        status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
        generation: 2,
      }),
      context
    );
    const statusUpdate: TaskStatusUpdateEvent = {
      taskId: 'task-1',
      contextId: 'ctx-1',
      status: working,
      metadata: {},
    };
    const published = AgentEvent.statusUpdate(statusUpdate);

    const returned = await new ResultManager(store, context).processEvent(published);

    expect(returned).toBe(published);
    expect(statusUpdate.generation).toBeUndefined();
    expect((await store.load('task-1', context))!.generation).toBe(2);
  });

  it('records timeline entries in generation order and leaves gaps for artifact updates (§3.2.8)', async () => {
    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('user-1', 'start'));
    const statusEvent = (state: TaskState) =>
      AgentEvent.statusUpdate({
        taskId: 'task-tl',
        contextId: 'ctx-1',
        status: { state, message: undefined, timestamp: undefined },
        metadata: {},
      });

    await rm.processEvent(AgentEvent.task(createTask('task-tl', 'ctx-1')));
    await rm.processEvent(statusEvent(TaskState.TASK_STATE_WORKING));
    await rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId: 'task-tl',
        contextId: 'ctx-1',
        artifact: createArtifact('art-1', 'chunk'),
        append: false,
        lastChunk: true,
        metadata: {},
      })
    );
    await rm.processEvent(statusEvent(TaskState.TASK_STATE_COMPLETED));
    // Ignored late update to terminal task must not append to timeline.
    await rm.processEvent(statusEvent(TaskState.TASK_STATE_WORKING));

    const finalTask = (await store.load('task-tl', context))!;
    expect(finalTask.generation).toBe(4);
    expect(finalTask.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
      ['status', 2],
      ['status', 4],
    ]);

    // A task created directly in a non-bare status gets unique generations for both entries.
    const rmImmediate = new ResultManager(store, context);
    rmImmediate.setContext(createMessage('user-imm', 'quick'));
    await rmImmediate.processEvent(
      AgentEvent.task(
        createTask('task-imm', 'ctx-1', {
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: createMessage('agent-imm', 'done', Role.ROLE_AGENT),
            timestamp: undefined,
          },
        })
      )
    );
    const immediateTask = (await store.load('task-imm', context))!;
    expect(immediateTask.generation).toBe(2);
    expect(immediateTask.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
      ['status', 2],
    ]);
  });

  it('skips saving unchanged follow-up Task echoes and advances on non-timeline Task mutations', async () => {
    const inputRequired: TaskStatus = {
      state: TaskState.TASK_STATE_INPUT_REQUIRED,
      message: createMessage('agent-q', 'clarify?', Role.ROLE_AGENT),
      timestamp: undefined,
    };
    const turn2UserMessage = createMessage('user-2', 'turn 2');
    const persisted = createTask('task-echo', 'ctx-1', {
      generation: 3,
      status: inputRequired,
      artifacts: [
        {
          ...createArtifact('art-prev', 'draft'),
          metadata: undefined,
          role: Role.ROLE_USER,
          startGeneration: 1,
          endGeneration: 1,
        },
      ],
      history: [turn2UserMessage],
      metadata: undefined,
      timeline: [
        { entry: { $case: 'status', value: inputRequired }, generation: 2 },
        { entry: { $case: 'message', value: turn2UserMessage }, generation: 3 },
      ],
    });
    await store.save(persisted, context);

    const saveSpy = vi.spyOn(store, 'save');
    const rmTurn2 = new ResultManager(store, context);
    rmTurn2.setContext(turn2UserMessage);
    // Echo omits timeline, role and artifact generations, carries undefined-valued metadata and bogus generation 99.
    const echoed = await rmTurn2.processEvent(
      AgentEvent.task({
        ...structuredClone(persisted),
        artifacts: [{ ...createArtifact('art-prev', 'draft'), metadata: { note: undefined } }],
        generation: 99,
        timeline: undefined,
        metadata: {},
      })
    );

    expect(saveSpy).not.toHaveBeenCalled();
    expect(echoed.kind === 'task' ? echoed.data.generation : undefined).toBe(3);
    expect(echoed.kind === 'task' ? echoed.data.artifacts?.[0].startGeneration : undefined).toBe(1);
    expect(echoed.kind === 'task' ? echoed.data.artifacts?.[0].endGeneration : undefined).toBe(1);
    expect(echoed.kind === 'task' ? echoed.data.timeline?.length : undefined).toBe(2);
    const afterEcho = (await store.load('task-echo', context))!;
    expect(afterEcho.generation).toBe(3);
    expect(afterEcho.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['status', 2],
      ['message', 3],
    ]);
    expect(afterEcho.artifacts?.[0].startGeneration).toBe(1);
    expect(afterEcho.artifacts?.[0].endGeneration).toBe(1);

    // A non-timeline Task mutation (new metadata, unchanged status) still advances generation.
    const updated = await rmTurn2.processEvent(
      AgentEvent.task({
        ...structuredClone(persisted),
        metadata: { revised: true },
      })
    );
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(updated.kind === 'task' ? updated.data.generation : undefined).toBe(4);
    expect(
      (await store.load('task-echo', context))!.timeline?.map((entry) => entry.generation)
    ).toEqual([2, 3]);
  });

  it('tracks artifact startGeneration and endGeneration across chunks and Task events (§3.2.8)', async () => {
    const rm = new ResultManager(store, context);
    rm.setContext(createMessage('user-art', 'go'));
    await rm.processEvent(AgentEvent.task(createTask('task-art', 'ctx-1')));

    const chunk1: TaskArtifactUpdateEvent = {
      taskId: 'task-art',
      contextId: 'ctx-1',
      artifact: {
        ...createArtifact('art-1', 'part1'),
        role: Role.ROLE_USER,
        startGeneration: 99,
        endGeneration: 99,
      },
      append: false,
      lastChunk: false,
      metadata: {},
    };
    const stamped1 = await rm.processEvent(AgentEvent.artifactUpdate(chunk1));
    expect(
      stamped1.kind === 'artifactUpdate' ? stamped1.data.artifact?.startGeneration : undefined
    ).toBe(2);
    expect(
      stamped1.kind === 'artifactUpdate' ? stamped1.data.artifact?.endGeneration : undefined
    ).toBe(2);
    // Shared bus input is never mutated.
    expect(chunk1.artifact?.startGeneration).toBe(99);
    expect(chunk1.artifact?.endGeneration).toBe(99);

    // Intermediate chunk advances endGeneration and keeps the original creator role.
    const stamped2 = await rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId: 'task-art',
        contextId: 'ctx-1',
        artifact: { ...createArtifact('art-1', 'part2'), role: Role.ROLE_AGENT },
        append: true,
        lastChunk: false,
        metadata: {},
      })
    );
    expect(
      stamped2.kind === 'artifactUpdate' ? stamped2.data.artifact?.startGeneration : undefined
    ).toBe(2);
    expect(
      stamped2.kind === 'artifactUpdate' ? stamped2.data.artifact?.endGeneration : undefined
    ).toBe(3);
    expect(stamped2.kind === 'artifactUpdate' ? stamped2.data.artifact?.role : undefined).toBe(
      Role.ROLE_USER
    );
    expect((await store.load('task-art', context))!.artifacts?.[0].role).toBe(Role.ROLE_USER);

    // Non-append replacement on an in-progress artifact preserves startGeneration and role (§3.2.8).
    const stampedReplace = await rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId: 'task-art',
        contextId: 'ctx-1',
        artifact: createArtifact('art-1', 'full rewrite'),
        append: false,
        lastChunk: false,
        metadata: {},
      })
    );
    expect(
      stampedReplace.kind === 'artifactUpdate'
        ? stampedReplace.data.artifact?.startGeneration
        : undefined
    ).toBe(2);
    expect(
      stampedReplace.kind === 'artifactUpdate'
        ? stampedReplace.data.artifact?.endGeneration
        : undefined
    ).toBe(4);
    expect(
      stampedReplace.kind === 'artifactUpdate' ? stampedReplace.data.artifact?.role : undefined
    ).toBe(Role.ROLE_USER);

    // Final chunk (`lastChunk: true`) fixes endGeneration on both emitted event and store.
    const stampedFinal = await rm.processEvent(
      AgentEvent.artifactUpdate({
        taskId: 'task-art',
        contextId: 'ctx-1',
        artifact: createArtifact('art-1', 'closing'),
        append: true,
        lastChunk: true,
        metadata: {},
      })
    );
    expect(
      stampedFinal.kind === 'artifactUpdate'
        ? stampedFinal.data.artifact?.startGeneration
        : undefined
    ).toBe(2);
    expect(
      stampedFinal.kind === 'artifactUpdate' ? stampedFinal.data.artifact?.endGeneration : undefined
    ).toBe(5);
    const persisted = (await store.load('task-art', context))!;
    expect(persisted.artifacts?.[0].startGeneration).toBe(2);
    expect(persisted.artifacts?.[0].endGeneration).toBe(5);
    expect(persisted.artifacts?.[0].role).toBe(Role.ROLE_USER);

    // Proto3 default `startGeneration: 0` is treated as unset, not preserved as 0,
    // and appending a role onto an unattributed artifact persists on both event and store.
    await store.save(
      createTask('task-zero-gen', 'ctx-1', {
        generation: 2,
        artifacts: [{ ...createArtifact('art-z', 'p1'), startGeneration: 0 }],
      }),
      context
    );
    const rmZero = new ResultManager(store, context);
    const stampedZero = await rmZero.processEvent(
      AgentEvent.artifactUpdate({
        taskId: 'task-zero-gen',
        contextId: 'ctx-1',
        artifact: { ...createArtifact('art-z', 'p2'), role: Role.ROLE_USER },
        append: true,
        lastChunk: false,
        metadata: {},
      })
    );
    expect(
      stampedZero.kind === 'artifactUpdate' ? stampedZero.data.artifact?.startGeneration : undefined
    ).toBe(3);
    expect(
      stampedZero.kind === 'artifactUpdate' ? stampedZero.data.artifact?.endGeneration : undefined
    ).toBe(3);
    expect(
      stampedZero.kind === 'artifactUpdate' ? stampedZero.data.artifact?.role : undefined
    ).toBe(Role.ROLE_USER);
    expect((await store.load('task-zero-gen', context))!.artifacts?.[0].role).toBe(Role.ROLE_USER);

    // Subsequent status updates do not modify an existing artifact's endGeneration.
    await rmZero.processEvent(
      AgentEvent.statusUpdate({
        taskId: 'task-zero-gen',
        contextId: 'ctx-1',
        status: {
          state: TaskState.TASK_STATE_COMPLETED,
          message: undefined,
          timestamp: undefined,
        },
        metadata: {},
      })
    );
    expect((await store.load('task-zero-gen', context))!.artifacts?.[0].endGeneration).toBe(3);

    // Inline artifacts on a Task deduplicate by artifactId, interleave before status,
    // stamp both startGeneration and endGeneration, and return the full merged Task.
    const rmInline = new ResultManager(store, context);
    rmInline.setContext(createMessage('user-inline', 'make'));
    const inlineReturned = await rmInline.processEvent(
      AgentEvent.task(
        createTask('task-inline', 'ctx-1', {
          artifacts: [
            createArtifact('art-inline', 'draft'),
            {
              ...createArtifact('art-inline', 'final'),
              role: Role.ROLE_USER,
              startGeneration: 99,
            },
          ],
          status: {
            state: TaskState.TASK_STATE_INPUT_REQUIRED,
            message: createMessage('agent-inline', 'check', Role.ROLE_AGENT),
            timestamp: undefined,
          },
        })
      )
    );
    const inlineTask = (await store.load('task-inline', context))!;
    expect(inlineTask.generation).toBe(3);
    expect(inlineTask.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
      ['status', 3],
    ]);
    expect(inlineTask.artifacts).toHaveLength(1);
    expect(inlineTask.artifacts?.[0].startGeneration).toBe(2);
    expect(inlineTask.artifacts?.[0].endGeneration).toBe(2);
    expect(
      inlineReturned.kind === 'task'
        ? [
            inlineReturned.data.artifacts?.[0].startGeneration,
            inlineReturned.data.artifacts?.[0].endGeneration,
          ]
        : undefined
    ).toEqual([2, 2]);
    expect(inlineReturned.kind === 'task' ? inlineReturned.data.timeline : undefined).toEqual(
      inlineTask.timeline
    );

    // Follow-up Task updating an existing artifact and adding a new one preserves
    // startGeneration/role and updates endGeneration to each artifact's new generation.
    const turn2Returned = await rmInline.processEvent(
      AgentEvent.task(
        createTask('task-inline', 'ctx-1', {
          artifacts: [
            createArtifact('art-inline', 'revised'),
            createArtifact('art-added', 'extra'),
          ],
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
        })
      )
    );
    const afterTurn2 = (await store.load('task-inline', context))!;
    expect(afterTurn2.generation).toBe(6);
    expect(
      afterTurn2.artifacts?.map((art) => [art.artifactId, art.startGeneration, art.endGeneration])
    ).toEqual([
      ['art-inline', 2, 4],
      ['art-added', 5, 5],
    ]);
    expect(afterTurn2.artifacts?.[0].role).toBe(Role.ROLE_USER);
    expect(afterTurn2.timeline?.map((entry) => [entry.entry?.$case, entry.generation])).toEqual([
      ['message', 1],
      ['status', 3],
      ['status', 6],
    ]);
    expect(
      turn2Returned.kind === 'task'
        ? turn2Returned.data.artifacts?.map((art) => [art.startGeneration, art.endGeneration])
        : undefined
    ).toEqual([
      [2, 4],
      [5, 5],
    ]);
  });
});

describe('ResultManager task plugin hooks', () => {
  const context = new ServerCallContext();
  let store: InMemoryTaskStore;
  let infos: TaskEventInfo[];
  let manager: ResultManager;

  function statusUpdate(taskId: string, state: TaskState) {
    return AgentEvent.statusUpdate({
      taskId,
      contextId: 'c1',
      status: { state, message: undefined, timestamp: undefined },
      metadata: {},
    });
  }

  beforeEach(() => {
    store = new InMemoryTaskStore();
    infos = [];
    manager = new ResultManager(
      store,
      context,
      sequential({ name: 'recorder', onTaskEvent: (info) => void infos.push(info) })
    );
  });

  it('reports each write with the state persisted before it', async () => {
    const created = AgentEvent.task(createTask('t1', 'c1'));
    await manager.processEvent(created);
    await manager.processEvent(statusUpdate('t1', TaskState.TASK_STATE_WORKING));
    await manager.processEvent(
      AgentEvent.artifactUpdate({
        taskId: 't1',
        contextId: 'c1',
        artifact: createArtifact('a1', 'hello'),
        append: false,
        lastChunk: true,
        metadata: {},
      })
    );
    await manager.processEvent(
      AgentEvent.task(
        createTask('t1', 'c1', {
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
        })
      )
    );

    expect(infos.map((i) => [i.event?.kind, i.fromState, i.toState])).toEqual([
      ['task', undefined, TaskState.TASK_STATE_SUBMITTED],
      ['statusUpdate', TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING],
      ['artifactUpdate', TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_WORKING],
      ['task', TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_COMPLETED],
    ]);
    expect(infos[0]).toMatchObject({ taskId: 't1', event: created, context });
    expect(infos.at(-1)!.task).toEqual(await store.load('t1', context));
  });

  it('does not report writes that were skipped or failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await manager.processEvent(AgentEvent.task(createTask('t1', 'c1')));
    await manager.processEvent(statusUpdate('t1', TaskState.TASK_STATE_COMPLETED));
    infos = [];

    // Terminal task, unknown task, and message events don't write.
    await manager.processEvent(statusUpdate('t1', TaskState.TASK_STATE_WORKING));
    await manager.processEvent(statusUpdate('unknown', TaskState.TASK_STATE_WORKING));
    await manager.processEvent(AgentEvent.message(createMessage('m1', 'hi', Role.ROLE_AGENT)));
    vi.spyOn(store, 'save').mockRejectedValue(new Error('disk full'));
    await expect(manager.processEvent(AgentEvent.task(createTask('t2', 'c1')))).rejects.toThrow(
      'disk full'
    );

    expect(infos).toEqual([]);
  });

  it('lets a hook write to the same task without deadlocking', { timeout: 1000 }, async () => {
    // E.g. a policy plugin that cancels the task it was told about.
    const hookManager = new ResultManager(
      store,
      context,
      sequential({
        name: 'canceller',
        onTaskEvent: async (info) => {
          infos.push(info);
          if (info.toState === TaskState.TASK_STATE_SUBMITTED) {
            await hookManager.processEvent(statusUpdate('t1', TaskState.TASK_STATE_CANCELED));
          }
        },
      })
    );

    await hookManager.processEvent(AgentEvent.task(createTask('t1', 'c1')));

    expect(infos.map((i) => [i.fromState, i.toState])).toEqual([
      [undefined, TaskState.TASK_STATE_SUBMITTED],
      [TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_CANCELED],
    ]);
    expect((await store.load('t1', context))?.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it('serializes concurrent writes from co-owners sharing an OwnerResolver scope', async () => {
    const teamStore = new InMemoryTaskStore(() => 'team');
    const taskId = 'task-co-owners-1';
    const contextId = 'ctx-co-owners-1';
    const aliceCtx = new ServerCallContext({
      user: { isAuthenticated: true, userName: 'alice' },
    });
    const bobCtx = new ServerCallContext({
      user: { isAuthenticated: true, userName: 'bob' },
    });

    await teamStore.save(
      createTask(taskId, contextId, {
        history: [createMessage('seed-1', 'seed')],
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
      }),
      aliceCtx
    );

    const rmAlice = new ResultManager(teamStore, aliceCtx);
    rmAlice.setContext(createMessage('user-A', 'from alice'));
    const rmBob = new ResultManager(teamStore, bobCtx);
    rmBob.setContext(createMessage('user-B', 'from bob'));

    const taskEvent = createTask(taskId, contextId, {
      status: {
        state: TaskState.TASK_STATE_WORKING,
        message: undefined,
        timestamp: undefined,
      },
      history: [],
    });

    await Promise.all([
      rmAlice.processEvent(AgentEvent.task(structuredClone(taskEvent))),
      rmBob.processEvent(AgentEvent.task(structuredClone(taskEvent))),
    ]);

    const final = await teamStore.load(taskId, aliceCtx);
    const ids = (final!.history ?? []).map((m) => m.messageId);
    expect(ids).toContain('seed-1');
    expect(ids).toContain('user-A');
    expect(ids).toContain('user-B');
  });

  it('serializes withTaskWriteLock follow-up writes against a co-owner ResultManager drain', async () => {
    const teamStore = new InMemoryTaskStore(() => 'team');
    const taskId = 'task-co-owners-2';
    const contextId = 'ctx-co-owners-2';
    const aliceCtx = new ServerCallContext({
      user: { isAuthenticated: true, userName: 'alice' },
    });
    const bobCtx = new ServerCallContext({
      user: { isAuthenticated: true, userName: 'bob' },
    });

    await teamStore.save(
      createTask(taskId, contextId, {
        history: [createMessage('seed-1', 'seed')],
        status: {
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: undefined,
          timestamp: undefined,
        },
      }),
      aliceCtx
    );

    let releaseAliceSave!: () => void;
    const aliceSaveGate = new Promise<void>((r) => (releaseAliceSave = r));
    let aliceSaveStarted!: () => void;
    const aliceSaveStartedPromise = new Promise<void>((r) => (aliceSaveStarted = r));

    const slowStore: InMemoryTaskStore = Object.create(teamStore) as InMemoryTaskStore;
    let firstSave = true;
    slowStore.save = async (task, ctx) => {
      if (firstSave) {
        firstSave = false;
        aliceSaveStarted();
        await aliceSaveGate;
      }
      return teamStore.save(task, ctx);
    };
    slowStore.load = (id, ctx) => teamStore.load(id, ctx);

    const rmAlice = new ResultManager(slowStore, aliceCtx);
    const aliceDrain = rmAlice.processEvent(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          timestamp: undefined,
          message: createMessage('agent-1', 'from drain', Role.ROLE_AGENT),
        },
        metadata: {},
      })
    );

    await aliceSaveStartedPromise;

    let bobEntered = false;
    const bobFollowUp = withTaskWriteLock(bobCtx, taskId, async () => {
      bobEntered = true;
      const loaded = await teamStore.load(taskId, bobCtx);
      loaded!.history = [...(loaded!.history ?? []), createMessage('bob-1', 'from bob')];
      await teamStore.save(loaded!, bobCtx);
    });

    // Give microtasks a chance to run; bob must still be waiting on alice's lock.
    await Promise.resolve();
    expect(bobEntered).toBe(false);

    releaseAliceSave();
    await Promise.all([aliceDrain, bobFollowUp]);

    const final = await teamStore.load(taskId, aliceCtx);
    const ids = (final!.history ?? []).map((m) => m.messageId);
    expect(ids).toContain('seed-1');
    expect(ids).toContain('agent-1');
    expect(ids).toContain('bob-1');
  });
});
