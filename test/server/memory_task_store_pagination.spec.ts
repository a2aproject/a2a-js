import { describe, expect, it } from 'vitest';

import { InMemoryTaskStore } from '../../src/server/store.js';
import { TaskState, type Task } from '../../src/types/pb/a2a.js';
import { makeContext, makeListRequest, makeTask } from '../support/database/builders.js';

describe('InMemoryTaskStore pagination without status timestamps', () => {
  const context = makeContext({ tenant: 'acme', user: 'alice' });

  it.each([1, 2, 3])(
    'pages through tasks without a status timestamp, with page size %i',
    async (pageSize) => {
      const store = new InMemoryTaskStore();
      const entries: Task[] = [
        makeTask({
          id: 'untimed-b',
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: '' },
        }),
        makeTask({
          id: 'dated-old',
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        }),
        makeTask({ id: 'untimed-a', status: undefined }),
        makeTask({
          id: 'untimed-d',
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
        }),
        makeTask({
          id: 'dated-new',
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: '2026-03-01T00:00:00.000Z',
          },
        }),
        makeTask({
          id: 'untimed-c',
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
        }),
      ];
      for (const task of entries) {
        await store.save(task, context);
      }

      const expected = [
        'dated-new',
        'dated-old',
        'untimed-d',
        'untimed-c',
        'untimed-b',
        'untimed-a',
      ];
      const seen: string[] = [];
      const cursors: string[] = [];
      let pageToken = '';
      for (let page = 0; page < expected.length; page++) {
        const response = await store.list(makeListRequest({ pageSize, pageToken }), context);
        expect(response.tasks.length).toBe(Math.min(pageSize, expected.length - seen.length));
        seen.push(...response.tasks.map((task) => task.id));
        pageToken = response.nextPageToken;
        if (!pageToken) break;
        cursors.push(atob(pageToken));
      }

      expect(pageToken).toBe('');
      expect(seen).toEqual(expected);
      const expectedCursors: string[] = [];
      for (let end = pageSize; end < expected.length; end += pageSize) {
        const last = entries.find((task) => task.id === expected[end - 1])!;
        expectedCursors.push((last.status?.timestamp || '') + '|' + last.id);
      }
      expect(cursors).toEqual(expectedCursors);
      expect(cursors.some((cursor) => cursor.startsWith('|'))).toBe(true);
    }
  );
});
