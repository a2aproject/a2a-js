import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpanKind, SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import { OpenTelemetryPlugin } from '../../src/plugins/otel/index.js';
import type { ClientRequest, ClientResponse, ServerRequest } from '../../src/plugins/index.js';
import { STATE_HEADERS_KEY, ServerCallContext } from '../../src/server/context.js';
import { TaskNotFoundError } from '../../src/errors/index.js';
import { AgentCard, Task, TaskState } from '../../src/index.js';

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
afterEach(() => vi.unstubAllEnvs());

const agentCard = { name: 'Weather', description: 'Forecasts', version: '1.0.0' } as AgentCard;
const message = { messageId: 'm1', taskId: '', contextId: '', referenceTaskIds: ['t0'] };
const task = {
  id: 't1',
  contextId: 'c1',
  status: { state: TaskState.TASK_STATE_COMPLETED },
  artifacts: [],
  history: [],
} as unknown as Task;
const statusUpdate = (taskId: string, state: TaskState) => ({
  payload: { $case: 'statusUpdate', value: { taskId, contextId: 'c1', status: { state } } },
});
const artifactUpdate = {
  payload: { $case: 'artifactUpdate', value: { taskId: 't1', contextId: 'c1' } },
};

const spans = () => exporter.getFinishedSpans();

function clientRequest(method: ClientRequest['method'], payload: unknown): ClientRequest {
  return {
    method,
    payload,
    agentCard,
    protocolVersion: '1.0',
    endpoint: 'http://localhost:4000/a2a',
    options: { serviceParameters: {} },
  };
}

function clientResponse(request: ClientRequest, outcome: Partial<ClientResponse>): ClientResponse {
  return {
    method: request.method,
    options: request.options,
    isStreamEvent: false,
    isFinal: true,
    ...outcome,
  };
}

function serverRequest(callContext = new ServerCallContext()): ServerRequest {
  return { method: 'GetTask', payload: { tenant: '', id: 't1' }, context: callContext, agentCard };
}

describe('OpenTelemetryPlugin', () => {
  describe('client', () => {
    it('reports a call as a CLIENT span with the request and response attributes', () => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('SendMessage', { tenant: 'acme', message });

      plugin.beforeClientRequest(request);
      plugin.afterClientRequest(clientResponse(request, { payload: task }));

      expect(spans()).toHaveLength(1);
      const [span] = spans();
      expect(span.name).toBe('SendMessage');
      expect(span.kind).toBe(SpanKind.CLIENT);
      expect(span.attributes).toEqual({
        'a2a.method.name': 'SendMessage',
        'gen_ai.agent.name': 'Weather',
        'gen_ai.agent.description': 'Forecasts',
        'gen_ai.agent.version': '1.0.0',
        'a2a.message.id': 'm1',
        'a2a.message.reference_task_ids': ['t0'],
        'a2a.tenant': 'acme',
        'a2a.protocol.version': '1.0',
        'server.address': 'localhost',
        'server.port': 4000,
        'a2a.task.id': 't1',
        'gen_ai.conversation.id': 'c1',
        'a2a.task.state': 'TASK_STATE_COMPLETED',
      });
      expect(request.options.serviceParameters?.traceparent).toContain(span.spanContext().spanId);
    });

    it('runs the call with its span active', () => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('GetTask', { tenant: '', id: 't1' });

      plugin.beforeClientRequest(request);
      const active = plugin.aroundClientRequest(request, () => trace.getActiveSpan());
      plugin.afterClientRequest(clientResponse(request, { payload: task }));

      expect(active?.spanContext().spanId).toBe(spans()[0].spanContext().spanId);
    });

    it.each([
      ['leaves out a task state that changes', TaskState.TASK_STATE_COMPLETED, undefined],
      ['reports one that repeats', TaskState.TASK_STATE_WORKING, 'TASK_STATE_WORKING'],
    ])('ends a stream at its final response and %s', (_, lastState, expectedState) => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('SendStreamingMessage', { tenant: '', message });

      plugin.beforeClientRequest(request);
      for (const payload of [
        statusUpdate('t1', TaskState.TASK_STATE_WORKING),
        artifactUpdate,
        statusUpdate('t1', lastState),
      ]) {
        plugin.afterClientRequest(
          clientResponse(request, { payload, isStreamEvent: true, isFinal: false })
        );
      }
      expect(spans()).toHaveLength(0);
      plugin.afterClientRequest(clientResponse(request, {}));

      expect(spans()[0].attributes).toMatchObject({
        'a2a.task.id': 't1',
        'gen_ai.conversation.id': 'c1',
      });
      expect(spans()[0].attributes['a2a.task.state']).toBe(expectedState);
    });

    it('leaves out a task ID that differs across the call', () => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('SendStreamingMessage', { tenant: '', message });

      plugin.beforeClientRequest(request);
      for (const taskId of ['t1', 't2']) {
        const payload = statusUpdate(taskId, TaskState.TASK_STATE_WORKING);
        plugin.afterClientRequest(
          clientResponse(request, { payload, isStreamEvent: true, isFinal: false })
        );
      }
      plugin.afterClientRequest(clientResponse(request, {}));

      expect(spans()[0].attributes).not.toHaveProperty('a2a.task.id');
    });

    it('reports no task attributes for ListTasks', () => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('ListTasks', { tenant: '', contextId: 'c1' });

      plugin.beforeClientRequest(request);
      plugin.afterClientRequest(clientResponse(request, { payload: { tasks: [task] } }));

      expect(spans()[0].attributes).not.toHaveProperty('gen_ai.conversation.id');
      expect(spans()[0].attributes).not.toHaveProperty('a2a.task.id');
    });

    it('marks a failed call with the A2A error reason', () => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('GetTask', { tenant: '', id: 't9' });
      const error = new TaskNotFoundError();

      plugin.beforeClientRequest(request);
      plugin.afterClientRequest(clientResponse(request, { error }));

      expect(spans()[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(spans()[0].attributes['error.type']).toBe(error.reason);
    });

    it('does not mark an aborted call as failed', () => {
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('GetTask', { tenant: '', id: 't1' });

      plugin.beforeClientRequest(request);
      const error = new DOMException('The operation was aborted.', 'AbortError');
      plugin.afterClientRequest(clientResponse(request, { error }));

      expect(spans()[0].status.code).toBe(SpanStatusCode.UNSET);
      expect(spans()[0].attributes).not.toHaveProperty('error.type');
    });

    it('does nothing when turned off through the environment', () => {
      vi.stubEnv('A2A_OTEL_PLUGIN_ENABLED', 'false');
      const plugin = new OpenTelemetryPlugin();
      const request = clientRequest('GetTask', { tenant: '', id: 't1' });

      plugin.beforeClientRequest(request);
      plugin.afterClientRequest(clientResponse(request, { payload: task }));

      expect(spans()).toHaveLength(0);
      expect(request.options.serviceParameters).toEqual({});
    });
  });

  describe('server', () => {
    it("reports a call as a SERVER span under the caller's trace context", () => {
      const plugin = new OpenTelemetryPlugin();
      const parent = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' };
      const callContext = new ServerCallContext({ tenant: 'acme', requestedVersion: '1.0' });
      callContext.state.set(STATE_HEADERS_KEY, {
        traceparent: `00-${parent.traceId}-${parent.spanId}-01`,
      });
      const request = serverRequest(callContext);

      plugin.beforeHandlerRun(request);
      plugin.afterHandlerRun({ ...request, payload: task, isStreamEvent: false, isFinal: true });

      const [span] = spans();
      expect(span.kind).toBe(SpanKind.SERVER);
      expect(span.spanContext().traceId).toBe(parent.traceId);
      expect(span.parentSpanContext?.spanId).toBe(parent.spanId);
      expect(span.attributes).toMatchObject({
        'a2a.method.name': 'GetTask',
        'a2a.tenant': 'acme',
        'a2a.protocol.version': '1.0',
        'a2a.task.id': 't1',
        'a2a.task.state': 'TASK_STATE_COMPLETED',
      });
    });

    it.each([
      ['HTTP', { 'http.request.method': 'POST' }, 'GetTask'],
      ['gRPC', { 'rpc.system.name': 'grpc' }, '/lf.a2a.v1.A2AService/GetTask'],
    ])('enriches an active %s server span instead of starting one', (_, attributes, name) => {
      const plugin = new OpenTelemetryPlugin();
      const transport = trace
        .getTracer('transport')
        .startSpan('/lf.a2a.v1.A2AService/GetTask', { kind: SpanKind.SERVER, attributes });
      const request = serverRequest();

      context.with(trace.setSpan(context.active(), transport), () =>
        plugin.beforeHandlerRun(request)
      );
      plugin.afterHandlerRun({ ...request, payload: task, isStreamEvent: false, isFinal: true });
      expect(spans()).toHaveLength(0);
      transport.end();

      expect(spans()).toHaveLength(1);
      expect(spans()[0].name).toBe(name);
      expect(spans()[0].attributes).toMatchObject({ ...attributes, 'a2a.method.name': 'GetTask' });
    });
  });
});
