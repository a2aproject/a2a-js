import { describe, it, expect } from 'vitest';
import {
  Artifact,
  GetTaskRequest,
  ListTasksRequest,
  Message,
  Part,
  Role,
  SendMessageRequest,
  StreamRequest,
  StreamResponse,
  Task,
  TaskState,
  TaskStatus,
  TaskStatusUpdateEvent,
  roleFromJSON,
  roleToJSON,
  taskStateFromJSON,
  taskStateToJSON,
} from '../src/index.js';

/**
 * proto3 JSON conformance for the generated codecs.
 *
 * These same messages go over the wire to SDKs that generate from the same
 * .proto with a different toolchain, so the JSON has to match. Cases were
 * found by round-tripping a shared corpus through this SDK and a2a-python and
 * diffing the output.
 *
 * `it.fails` marks a case that is known-broken today. When one gets fixed the
 * marker starts failing, so the fix can't land without flipping it.
 */

describe('proto3 JSON conformance', () => {
  describe('enums', () => {
    // Baseline: both spellings of a known value work, so the harness itself is sound.
    it('accepts a known value by name', () => {
      const out = TaskStatus.toJSON(TaskStatus.fromJSON({ state: 'TASK_STATE_WORKING' })) as any;
      expect(out.state).toBe('TASK_STATE_WORKING');
    });

    it('accepts a known value by number', () => {
      const out = TaskStatus.toJSON(TaskStatus.fromJSON({ state: 2 })) as any;
      expect(out.state).toBe('TASK_STATE_WORKING');
    });

    // TaskState currently stops at 8. When the spec adds 9, a 1.0 SDK sitting
    // between two newer peers has to pass it through rather than eat it.
    it('keeps an unknown value as its number', () => {
      const out = TaskStatus.toJSON(TaskStatus.fromJSON({ state: 99 })) as any;
      expect(out.state).toBe(99);
    });

    it('keeps an unknown TaskState number across ListTasksRequest and Task', () => {
      const req = ListTasksRequest.toJSON(ListTasksRequest.fromJSON({ status: 99 })) as any;
      expect(req.status).toBe(99);

      const task = Task.toJSON(Task.fromJSON({ id: 't1', status: { state: 9 } })) as any;
      expect(task.status.state).toBe(9);
    });

    it('keeps an unknown Role number across Message and Artifact', () => {
      expect(roleToJSON(roleFromJSON('ROLE_USER'))).toBe('ROLE_USER');
      expect(roleToJSON(roleFromJSON(1))).toBe('ROLE_USER');

      const msg = Message.toJSON(Message.fromJSON({ messageId: 'm1', role: 42 })) as any;
      expect(msg.role).toBe(42);

      const artifact = Artifact.toJSON(Artifact.fromJSON({ artifactId: 'a1', role: 42 })) as any;
      expect(artifact.role).toBe(42);
    });

    it('maps UNRECOGNIZED and non-integer inputs to UNRECOGNIZED', () => {
      expect(taskStateFromJSON('UNRECOGNIZED')).toBe(TaskState.UNRECOGNIZED);
      expect(taskStateToJSON(TaskState.UNRECOGNIZED)).toBe('UNRECOGNIZED');
      expect(taskStateFromJSON(3.14)).toBe(TaskState.UNRECOGNIZED);
      expect(taskStateFromJSON(Number.NaN)).toBe(TaskState.UNRECOGNIZED);
      expect(taskStateFromJSON('TASK_STATE_UNKNOWN')).toBe(TaskState.UNRECOGNIZED);

      expect(roleFromJSON('UNRECOGNIZED')).toBe(Role.UNRECOGNIZED);
      expect(roleToJSON(Role.UNRECOGNIZED)).toBe('UNRECOGNIZED');
      expect(roleFromJSON(1.5)).toBe(Role.UNRECOGNIZED);
      expect(roleFromJSON(Number.POSITIVE_INFINITY)).toBe(Role.UNRECOGNIZED);
      expect(roleFromJSON('ROLE_UNKNOWN')).toBe(Role.UNRECOGNIZED);
    });
  });

  describe('Timestamp', () => {
    it('leaves an already-normalized timestamp alone', () => {
      const out = TaskStatus.toJSON(
        TaskStatus.fromJSON({ state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:00:00Z' })
      ) as any;
      expect(out.timestamp).toBe('2026-01-01T00:00:00Z');
    });

    it.fails('rejects a value that is not a timestamp', () => {
      expect(() =>
        TaskStatus.fromJSON({ state: 'TASK_STATE_WORKING', timestamp: 'not-a-timestamp' })
      ).toThrow();
    });

    // proto3 JSON output is always Z-normalized. a2a-python emits
    // 2026-01-01T00:00:00Z for this input, so the two SDKs currently produce
    // different bytes for the same instant.
    it.fails('normalizes a non-UTC offset to Z', () => {
      const out = TaskStatus.toJSON(
        TaskStatus.fromJSON({ state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T05:30:00+05:30' })
      ) as any;
      expect(out.timestamp).toBe('2026-01-01T00:00:00Z');
    });
  });

  describe('Part.content oneof', () => {
    it('round-trips a text part', () => {
      const out = Part.toJSON(Part.fromJSON({ text: 'Café 日本語' })) as any;
      expect(out.text).toBe('Café 日本語');
    });

    it('round-trips a bytes part', () => {
      const out = Part.toJSON(
        Part.fromJSON({ raw: '+/8=', mediaType: 'application/octet-stream' })
      ) as any;
      expect(out.raw).toBe('+/8=');
    });

    // Part.data is a google.protobuf.Value, and null is a Value. Dropping it
    // turns a data part carrying null into a part with no content at all.
    it.fails('keeps the data arm when the value is null', () => {
      const out = Part.toJSON(Part.fromJSON({ data: null, mediaType: 'application/json' })) as any;
      expect(out).toHaveProperty('data', null);
    });

    // More than one member of a oneof is malformed input. Right now whichever
    // arm survives depends on the order of the generated fromJSON body.
    it.fails('rejects more than one content arm', () => {
      expect(() => Part.fromJSON({ text: 'hello', url: 'https://example.com/x' })).toThrow();
    });
  });

  describe('v1.1 fields', () => {
    it('writes int64 generation as a string and reads string or number', () => {
      const task = Task.fromJSON({ id: 't', generation: '7' });
      expect(task.generation).toBe(7);
      expect((Task.toJSON(task) as any).generation).toBe('7');
      expect(TaskStatusUpdateEvent.fromJSON({ generation: 3 }).generation).toBe(3);
    });

    it('omits unset 1.1 fields so a 1.0 payload round-trips unchanged', () => {
      const v10 = {
        id: 't',
        contextId: 'c',
        status: { state: 'TASK_STATE_WORKING' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'x' }] }],
      };
      expect(Task.toJSON(Task.fromJSON(v10))).toEqual(v10);
    });

    it('accepts objects built without the new optional fields', () => {
      const task: Task = {
        id: 't',
        contextId: 'c',
        status: undefined,
        artifacts: [],
        history: [],
        metadata: undefined,
      };
      expect(Task.toJSON(task)).toEqual({ id: 't', contextId: 'c' });
    });

    it('round-trips the timeline and artifact generations', () => {
      const json = {
        id: 't',
        timeline: [
          { message: { messageId: 'm', role: 'ROLE_USER' }, generation: '1' },
          { status: { state: 'TASK_STATE_WORKING' }, generation: '2' },
        ],
        artifacts: [
          { artifactId: 'a', startGeneration: '3', endGeneration: '4', role: 'ROLE_USER' },
        ],
        generation: '4',
      };
      expect(Task.toJSON(Task.fromJSON(json))).toEqual(json);
    });

    it('fails open on unknown TimelineEntry kinds while keeping generation (§3.2.8)', () => {
      const decoded = Task.fromJSON({
        id: 't',
        timeline: [{ futureKind: { value: 1 }, generation: '5' }],
      });
      expect(decoded.timeline).toEqual([{ entry: undefined, generation: 5 }]);
    });

    it('round-trips the new StreamResponse payloads', () => {
      const messageUpdate = {
        messageUpdate: { taskId: 't', message: { messageId: 'm' }, generation: '2' },
      };
      expect(StreamResponse.toJSON(StreamResponse.fromJSON(messageUpdate))).toEqual(messageUpdate);
      const error = { error: { code: 'INVALID', referenceId: 'm' } };
      expect(StreamResponse.toJSON(StreamResponse.fromJSON(error))).toEqual(error);
    });

    it('round-trips request fields', () => {
      const send = {
        artifactUpdates: [{ taskId: 't', artifact: { artifactId: 'a' } }],
        configuration: { timelineLength: 5, ifGenerationMatch: '3' },
      };
      expect(SendMessageRequest.toJSON(SendMessageRequest.fromJSON(send))).toEqual(send);
      const live = { subscribe: { id: 't', lastSeenGeneration: '9' } };
      expect(StreamRequest.toJSON(StreamRequest.fromJSON(live))).toEqual(live);
      const get = { id: 't', timelineLength: 0, currentGeneration: '2' };
      expect(GetTaskRequest.toJSON(GetTaskRequest.fromJSON(get))).toEqual(get);
      // Non-numeric JSON values must not coerce to 0/1 and bypass handler validation.
      for (const badValue of ['', '   ', false, true, []] as unknown[]) {
        expect(
          GetTaskRequest.fromJSON({ id: 't', timelineLength: badValue }).timelineLength
        ).toBeNaN();
      }
      expect(GetTaskRequest.fromJSON({ id: 't', timelineLength: '0' }).timelineLength).toBe(0);
    });
  });
});
