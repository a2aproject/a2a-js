import { describe, expect, it } from 'vitest';
import {
  A2AServiceService,
  GetTaskRequest,
  SendMessageResponse,
  TaskPushNotificationConfig,
} from '../../../src/grpc/pb/a2a.js';
import { Role, TaskView } from '../../../src/index.js';

describe('gRPC protobuf serialization', () => {
  it('preserves null values in task metadata', () => {
    const response: SendMessageResponse = {
      payload: {
        $case: 'task',
        value: {
          id: 'task-1',
          contextId: 'context-1',
          status: undefined,
          artifacts: [],
          history: [],
          metadata: {
            direct: null,
            nested: { value: null },
            items: [null, 'present'],
          },
        },
      },
    };

    const serialized = A2AServiceService.sendMessage.responseSerialize(response);
    const deserialized = A2AServiceService.sendMessage.responseDeserialize(serialized);

    expect(deserialized).toEqual(response);
  });

  it('round-trips v1.1 fields and leaves them out when unset', () => {
    const response: SendMessageResponse = {
      payload: {
        $case: 'task',
        value: {
          id: 'task-1',
          contextId: 'context-1',
          status: undefined,
          artifacts: [
            {
              artifactId: 'a',
              name: '',
              description: '',
              parts: [],
              metadata: undefined,
              extensions: [],
              startGeneration: 2,
              endGeneration: 3,
              role: Role.ROLE_USER,
            },
          ],
          history: [],
          timeline: [
            {
              entry: {
                $case: 'status',
                value: { state: 2, message: undefined, timestamp: undefined },
              },
              generation: 1,
            },
          ],
          metadata: undefined,
          generation: 3,
        },
      },
    };
    const roundTrip = (r: SendMessageResponse) =>
      A2AServiceService.sendMessage.responseDeserialize(
        A2AServiceService.sendMessage.responseSerialize(r)
      );

    expect(roundTrip(response)).toEqual(response);

    const v10: SendMessageResponse = {
      payload: {
        $case: 'task',
        value: {
          id: 'task-1',
          contextId: 'context-1',
          status: undefined,
          artifacts: [],
          history: [],
          metadata: undefined,
        },
      },
    };
    expect(roundTrip(v10)).toEqual(v10);
  });

  it('round-trips the task model timestamps and leaves them out when unset', () => {
    const response: SendMessageResponse = {
      payload: {
        $case: 'task',
        value: {
          id: 'task-1',
          contextId: 'context-1',
          status: undefined,
          artifacts: [
            {
              artifactId: 'a',
              name: '',
              description: '',
              parts: [],
              metadata: undefined,
              extensions: [],
              updatedAt: '2026-01-02T03:04:05.000Z',
            },
          ],
          history: [],
          timeline: [
            {
              entry: {
                $case: 'status',
                value: { state: 2, message: undefined, timestamp: undefined },
              },
              generation: 1,
              timestamp: '2026-01-02T03:04:05.000Z',
            },
          ],
          metadata: undefined,
          generation: 1,
          updatedAt: '2026-01-02T03:04:05.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    const roundTrip = (r: SendMessageResponse) =>
      A2AServiceService.sendMessage.responseDeserialize(
        A2AServiceService.sendMessage.responseSerialize(r)
      );

    expect(roundTrip(response)).toEqual(response);
    const decoded = roundTrip({
      payload: {
        $case: 'task',
        value: {
          id: 't',
          contextId: 'c',
          status: undefined,
          artifacts: [],
          history: [],
          metadata: undefined,
        },
      },
    });
    expect(decoded.payload?.value).not.toHaveProperty('updatedAt');
    expect(decoded.payload?.value).not.toHaveProperty('createdAt');
  });

  it('carries the task view on GetTask and leaves it out when unset', () => {
    const roundTrip = (r: GetTaskRequest) =>
      A2AServiceService.getTask.requestDeserialize(A2AServiceService.getTask.requestSerialize(r));

    expect(roundTrip({ tenant: '', id: 't', view: TaskView.TASK_VIEW_SUMMARY }).view).toBe(
      TaskView.TASK_VIEW_SUMMARY
    );
    expect(roundTrip({ tenant: '', id: 't' })).not.toHaveProperty('view');
  });

  it('round-trips TaskPushNotificationConfig.protocolVersion and omits it when unset', () => {
    const withVersion: TaskPushNotificationConfig = {
      tenant: '',
      id: 'cfg-1',
      taskId: 'task-1',
      url: 'https://example.test/hook',
      token: '',
      authentication: undefined,
      protocolVersion: '1.1',
    };
    const roundTrippedWithVersion = TaskPushNotificationConfig.decode(
      TaskPushNotificationConfig.encode(withVersion).finish()
    );
    expect(roundTrippedWithVersion).toEqual(withVersion);

    const withoutVersion: TaskPushNotificationConfig = {
      tenant: '',
      id: 'cfg-1',
      taskId: 'task-1',
      url: 'https://example.test/hook',
      token: '',
      authentication: undefined,
    };
    const roundTrippedWithoutVersion = TaskPushNotificationConfig.decode(
      TaskPushNotificationConfig.encode(withoutVersion).finish()
    );
    expect(roundTrippedWithoutVersion).toEqual(withoutVersion);
    expect(roundTrippedWithoutVersion.protocolVersion).toBeUndefined();
  });
});
