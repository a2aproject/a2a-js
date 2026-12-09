import { describe, it, afterEach, expect } from 'vitest';
import http, { Server } from 'http';
import { AddressInfo } from 'net';
import { Socket } from 'net';

import { DefaultPushNotificationSender } from '../../src/server/push_notification/default_push_notification_sender.js';
import { InMemoryPushNotificationStore } from '../../src/server/push_notification/push_notification_store.js';
import { ServerCallContext } from '../../src/server/context.js';
import { StreamResponse, TaskState } from '../../src/types/pb/a2a.js';

describe('DefaultPushNotificationSender response cleanup', () => {
  let server: Server | undefined;
  const openSockets = new Set<Socket>();

  afterEach(async () => {
    for (const socket of openSockets) {
      socket.destroy();
    }
    openSockets.clear();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  let receivedCount = 0;

  const startHangingWebhookServer = (statusCode: number): Promise<string> => {
    receivedCount = 0;
    return new Promise((resolve) => {
      server = http.createServer((_req, res) => {
        receivedCount += 1;
        res.writeHead(statusCode, { 'Content-Type': 'text/plain' });
        res.write('partial');
        // Intentionally never call res.end() to simulate a webhook holding the body open.
      });
      server.on('connection', (socket) => {
        openSockets.add(socket);
        socket.on('close', () => {
          openSockets.delete(socket);
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server!.address() as AddressInfo;
        resolve(`http://127.0.0.1:${address.port}/webhook`);
      });
    });
  };

  const makeStreamResponse = (taskId: string): StreamResponse => ({
    payload: {
      $case: 'statusUpdate',
      value: {
        taskId,
        contextId: 'ctx-1',
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: undefined,
          timestamp: undefined,
        },
        metadata: undefined,
      },
    },
  });

  it('releases sockets when a 200 webhook holds its response body open', async () => {
    const webhookUrl = await startHangingWebhookServer(200);
    const store = new InMemoryPushNotificationStore();
    const sender = new DefaultPushNotificationSender(store, { timeout: 1000 });
    const context = new ServerCallContext();

    await store.save('task-1', context, {
      id: 'cfg-1',
      taskId: 'task-1',
      url: webhookUrl,
      token: '',
      tenant: '',
      authentication: undefined,
    });

    const notificationCount = 10;
    for (let i = 0; i < notificationCount; i++) {
      await sender.send(makeStreamResponse('task-1'), context);
    }

    // Allow close events to propagate.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(receivedCount).toBe(notificationCount);
    // Without cancelling response.body, all 10 sockets would remain open.
    expect(openSockets.size).toBeLessThan(notificationCount);
  });

  it('releases sockets and still records error when a 500 webhook holds its response body open', async () => {
    const webhookUrl = await startHangingWebhookServer(500);
    const store = new InMemoryPushNotificationStore();
    const statuses: Array<number | undefined> = [];
    const errors: unknown[] = [];
    const sender = new DefaultPushNotificationSender(store, {
      timeout: 1000,
      plugins: [
        {
          name: 'test-push-observer',
          onPushSent: async ({ statusCode, error }) => {
            statuses.push(statusCode);
            if (error) errors.push(error);
          },
        },
      ],
    });
    const context = new ServerCallContext();

    await store.save('task-2', context, {
      id: 'cfg-2',
      taskId: 'task-2',
      url: webhookUrl,
      token: '',
      tenant: '',
      authentication: undefined,
    });

    const notificationCount = 5;
    for (let i = 0; i < notificationCount; i++) {
      await sender.send(makeStreamResponse('task-2'), context);
    }

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(receivedCount).toBe(notificationCount);
    expect(statuses).toEqual(Array(notificationCount).fill(500));
    expect(errors).toHaveLength(notificationCount);
    expect(openSockets.size).toBeLessThan(notificationCount);
  });
});
