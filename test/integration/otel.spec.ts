import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import express from 'express';
import * as grpc from '@grpc/grpc-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SpanKind, context, propagation, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';

import { AgentCard, TaskState, TaskStatus } from '../../src/index.js';
import {
  AgentEvent,
  AgentExecutor,
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  RequestContext,
} from '../../src/server/index.js';
import { jsonRpcHandler, restHandler, UserBuilder } from '../../src/server/express/index.js';
import { A2AService, grpcService } from '../../src/server/grpc/index.js';
import { ClientFactory, ClientFactoryOptions } from '../../src/client/factory.js';
import { GrpcTransportFactory } from '../../src/client/transports/grpc/grpc_transport.js';
import { OpenTelemetryPlugin } from '../../src/plugins/otel/index.js';
import { agentCard, makeParams } from './support/fixtures.js';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
beforeAll(() => provider.register());
afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
  propagation.disable();
});
beforeEach(() => exporter.reset());

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/** Completes every task it is given. */
class CompletingAgent implements AgentExecutor {
  async execute({ taskId, contextId }: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const status: TaskStatus = {
      state: TaskState.TASK_STATE_COMPLETED,
      message: undefined,
      timestamp: undefined,
    };
    bus.publish(
      AgentEvent.task({ id: taskId, contextId, status, artifacts: [], history: [], metadata: {} })
    );
  }

  async cancelTask(): Promise<void> {}
}

const bindings = ['JSONRPC', 'HTTP+JSON', 'GRPC'] as const;
type Binding = (typeof bindings)[number];

/** Serves the agent over every binding, with the plugin; returns its card. */
async function serve(): Promise<AgentCard> {
  const card: AgentCard = {
    ...agentCard,
    supportedInterfaces: bindings.map((protocolBinding) => ({
      url: '',
      protocolBinding,
      tenant: '',
      protocolVersion: '1.0',
    })),
  };
  const requestHandler = new DefaultRequestHandler(
    card,
    new InMemoryTaskStore(),
    new CompletingAgent(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { plugins: [new OpenTelemetryPlugin()] }
  );
  const userBuilder = UserBuilder.noAuthentication;

  const app = express();
  app.use('/rpc', jsonRpcHandler({ requestHandler, userBuilder }));
  app.use('/rest', restHandler({ requestHandler, userBuilder }));
  const http = app.listen(0);
  await once(http, 'listening');
  closers.push(() => http.close());
  const base = `http://localhost:${(http.address() as AddressInfo).port}`;

  const rpc = new grpc.Server();
  rpc.addService(A2AService, grpcService({ requestHandler, userBuilder }));
  const port = await new Promise<number>((resolve, reject) =>
    rpc.bindAsync('localhost:0', grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p)
    )
  );
  closers.push(() => rpc.forceShutdown());

  const urls = { JSONRPC: `${base}/rpc`, 'HTTP+JSON': `${base}/rest`, GRPC: `localhost:${port}` };
  for (const i of card.supportedInterfaces) i.url = urls[i.protocolBinding as Binding];
  return card;
}

describe('OpenTelemetryPlugin over every binding', () => {
  it.each(bindings)(
    'puts the client and server spans of a call over %s in one trace',
    async (binding) => {
      const card = await serve();
      const client = await new ClientFactory(
        ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
          transports: [new GrpcTransportFactory()],
          preferredTransports: [binding],
          clientConfig: { plugins: [new OpenTelemetryPlugin()] },
        })
      ).createFromAgentCard(card);

      await client.sendMessage(makeParams('m1'));

      const spans = exporter.getFinishedSpans();
      const clientSpan = spans.find((span) => span.kind === SpanKind.CLIENT);
      const serverSpan = spans.find((span) => span.kind === SpanKind.SERVER);
      expect(clientSpan?.name).toBe('SendMessage');
      expect(serverSpan?.name).toBe('SendMessage');
      expect(serverSpan?.spanContext().traceId).toBe(clientSpan?.spanContext().traceId);
      expect(serverSpan?.parentSpanContext?.spanId).toBe(clientSpan?.spanContext().spanId);

      const endpoint = new URL(binding === 'GRPC' ? `grpc://${client.endpoint}` : client.endpoint!);
      expect(clientSpan?.attributes).toMatchObject({
        'a2a.protocol.version': '1.0',
        'server.address': 'localhost',
        'server.port': Number(endpoint.port),
        'a2a.task.state': 'TASK_STATE_COMPLETED',
      });
      for (const span of [clientSpan, serverSpan]) {
        expect(span?.attributes).toMatchObject({
          'a2a.method.name': 'SendMessage',
          'a2a.message.id': 'm1',
          'gen_ai.agent.name': agentCard.name,
        });
        expect(span?.attributes['a2a.task.id']).toBe(clientSpan?.attributes['a2a.task.id']);
      }
    }
  );
});
