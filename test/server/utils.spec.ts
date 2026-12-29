import { describe, it, expect } from 'vitest';

import { TaskState } from '../../src/types/pb/a2a.js';
import {
  AUTH_REQUIRED_STATE_LIST,
  INPUT_REQUIRED_STATE_LIST,
  INTERRUPTED_STATE_LIST,
  TERMINAL_STATE_LIST,
  encodePageToken,
  decodePageToken,
} from '../../src/server/utils.js';
import { RequestMalformedError } from '../../src/errors/index.js';

describe('utils interrupted-state lists', () => {
  describe('INPUT_REQUIRED_STATE_LIST', () => {
    it('contains exactly TASK_STATE_INPUT_REQUIRED', () => {
      expect(INPUT_REQUIRED_STATE_LIST).toEqual([TaskState.TASK_STATE_INPUT_REQUIRED]);
    });

    it('does not contain TASK_STATE_AUTH_REQUIRED', () => {
      expect(INPUT_REQUIRED_STATE_LIST).not.toContain(TaskState.TASK_STATE_AUTH_REQUIRED);
    });

    it('does not contain any terminal state', () => {
      for (const terminal of TERMINAL_STATE_LIST) {
        expect(INPUT_REQUIRED_STATE_LIST).not.toContain(terminal);
      }
    });
  });

  describe('AUTH_REQUIRED_STATE_LIST', () => {
    it('contains exactly TASK_STATE_AUTH_REQUIRED', () => {
      expect(AUTH_REQUIRED_STATE_LIST).toEqual([TaskState.TASK_STATE_AUTH_REQUIRED]);
    });

    it('does not contain TASK_STATE_INPUT_REQUIRED', () => {
      expect(AUTH_REQUIRED_STATE_LIST).not.toContain(TaskState.TASK_STATE_INPUT_REQUIRED);
    });

    it('does not contain any terminal state', () => {
      for (const terminal of TERMINAL_STATE_LIST) {
        expect(AUTH_REQUIRED_STATE_LIST).not.toContain(terminal);
      }
    });
  });

  describe('INTERRUPTED_STATE_LIST', () => {
    it('is the union of INPUT_REQUIRED_STATE_LIST and AUTH_REQUIRED_STATE_LIST', () => {
      expect(new Set(INTERRUPTED_STATE_LIST)).toEqual(
        new Set([...INPUT_REQUIRED_STATE_LIST, ...AUTH_REQUIRED_STATE_LIST])
      );
    });

    it('contains both TASK_STATE_INPUT_REQUIRED and TASK_STATE_AUTH_REQUIRED', () => {
      expect(INTERRUPTED_STATE_LIST).toContain(TaskState.TASK_STATE_INPUT_REQUIRED);
      expect(INTERRUPTED_STATE_LIST).toContain(TaskState.TASK_STATE_AUTH_REQUIRED);
    });

    it('has length equal to sum of component lists (no overlap)', () => {
      expect(INTERRUPTED_STATE_LIST).toHaveLength(
        INPUT_REQUIRED_STATE_LIST.length + AUTH_REQUIRED_STATE_LIST.length
      );
    });

    it('does not contain any terminal state', () => {
      for (const terminal of TERMINAL_STATE_LIST) {
        expect(INTERRUPTED_STATE_LIST).not.toContain(terminal);
      }
    });

    it('INPUT_REQUIRED_STATE_LIST and AUTH_REQUIRED_STATE_LIST are disjoint', () => {
      const inputSet = new Set(INPUT_REQUIRED_STATE_LIST);
      for (const state of AUTH_REQUIRED_STATE_LIST) {
        expect(inputSet.has(state)).toBe(false);
      }
    });
  });
});

describe('decodePageToken', () => {
  it('round-trips a valid token produced by encodePageToken', () => {
    const token = encodePageToken('2026-01-01T00:00:00.000Z', 'task|123');
    expect(decodePageToken(token)).toEqual({
      timestamp: '2026-01-01T00:00:00.000Z',
      id: 'task|123',
    });
  });

  it('rejects non-base64 characters that Buffer.from silently ignores', () => {
    const valid = encodePageToken('2026-01-01T00:00:00.000Z', 'task-1');
    expect(() => decodePageToken(`!!!${valid}!!!`)).toThrow(RequestMalformedError);
  });

  it.each(['task-1', 'task|123'])('round-trips an empty timestamp with id %s', (id) => {
    const token = encodePageToken('', id);
    expect(decodePageToken(token)).toEqual({ timestamp: '', id });
  });

  it('rejects empty id segments', () => {
    const emptyId = Buffer.from('2026-01-01T00:00:00.000Z|').toString('base64');
    const emptyTimestampAndId = Buffer.from('|').toString('base64');
    expect(() => decodePageToken(emptyId)).toThrow(RequestMalformedError);
    expect(() => decodePageToken(emptyTimestampAndId)).toThrow(RequestMalformedError);
  });

  it('rejects invalid tokens with an empty timestamp or no separator', () => {
    const valid = encodePageToken('', 'task-1');
    expect(() => decodePageToken('!!!' + valid + '!!!')).toThrow(RequestMalformedError);
    expect(() => decodePageToken(valid.replace(/=+$/, ''))).toThrow(RequestMalformedError);
    const noSeparator = Buffer.from('task-1').toString('base64');
    expect(() => decodePageToken(noSeparator)).toThrow(RequestMalformedError);
  });
});
