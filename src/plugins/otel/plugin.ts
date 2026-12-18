import {
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import { STATE_HEADERS_KEY } from '../../server/context.js';
import type { RequestOptions } from '../../client/multitransport-client.js';
import type {
  A2APlugin,
  ClientRequest,
  ClientResponse,
  ServerRequest,
  ServerResponse,
} from '../types.js';
import {
  collectResponse,
  setClientRequestAttributes,
  setServerRequestAttributes,
} from './attributes.js';
import { CallState } from './call_state.js';
import { A2A_METHOD_NAME, ERROR_TYPE, errorType } from './semconv.js';

/** Set to `false` to turn the plugin into a no-op without removing it. */
export const ENABLED_ENV_VAR = 'A2A_OTEL_PLUGIN_ENABLED';

/** Name of the instrumentation scope the spans are reported under. */
export const INSTRUMENTATION_SCOPE = 'a2a-js-sdk.otel';

const STATE_KEY = 'a2a.otel.call';

/** Options for {@link OpenTelemetryPlugin}. */
export interface OpenTelemetryPluginOptions {
  /** Provider the tracer is taken from. Defaults to the global provider. */
  tracerProvider?: TracerProvider;
}

/**
 * Reports A2A client and server calls as OpenTelemetry spans, following the
 * A2A semantic conventions.
 *
 * The application configures the OpenTelemetry SDK and its exporter; this
 * plugin only creates spans. When the request reaches the server inside an
 * instrumented HTTP or gRPC server span, that span is enriched with the A2A
 * attributes instead of starting a nested one.
 */
export class OpenTelemetryPlugin implements A2APlugin {
  readonly name = 'opentelemetry';

  private readonly enabled: boolean;
  private readonly tracer: Tracer;
  /** Client calls in flight, keyed by the per-call options `Client` builds. */
  private readonly clientCalls = new WeakMap<RequestOptions, CallState>();

  constructor(options: OpenTelemetryPluginOptions = {}) {
    this.enabled = envEnabled();
    this.tracer = (options.tracerProvider ?? trace.getTracerProvider()).getTracer(
      INSTRUMENTATION_SCOPE
    );
  }

  beforeClientRequest(request: ClientRequest): void {
    if (!this.enabled) {
      return;
    }
    const span = this.tracer.startSpan(request.method, { kind: SpanKind.CLIENT });
    const state = new CallState(span);
    state.set(A2A_METHOD_NAME, request.method);
    setClientRequestAttributes(state, request);

    request.options.serviceParameters ??= {};
    propagation.inject(trace.setSpan(context.active(), span), request.options.serviceParameters);
    this.clientCalls.set(request.options, state);
  }

  aroundClientRequest<T>(request: ClientRequest, next: () => T): T {
    const state = this.clientCalls.get(request.options);
    return state ? context.with(trace.setSpan(context.active(), state.span), next) : next();
  }

  afterClientRequest(response: ClientResponse): void {
    const state = this.clientCalls.get(response.options);
    if (!state) {
      return;
    }
    collectResponse(state, response.method, response.payload, response.isStreamEvent);
    if (response.isFinal) {
      this.clientCalls.delete(response.options);
      finish(state, response.error);
    }
  }

  beforeHandlerRun(request: ServerRequest): void {
    if (!this.enabled) {
      return;
    }
    const current = trace.getActiveSpan();
    const transport = transportKind(current);
    let state: CallState;
    if (current && transport) {
      state = new CallState(current, false);
      if (transport === 'http') {
        current.updateName(request.method);
      }
    } else {
      state = new CallState(
        this.tracer.startSpan(request.method, { kind: SpanKind.SERVER }, parentContext(request))
      );
    }
    request.context.state.set(STATE_KEY, state);
    state.set(A2A_METHOD_NAME, request.method);
    setServerRequestAttributes(state, request);
  }

  aroundHandlerRun<T>(request: ServerRequest, next: () => T): T {
    const state = request.context.state.get(STATE_KEY) as CallState | undefined;
    if (!state?.isOwned) {
      return next();
    }
    return context.with(trace.setSpan(context.active(), state.span), next);
  }

  afterHandlerRun(response: ServerResponse): void {
    const state = response.context.state.get(STATE_KEY) as CallState | undefined;
    if (!state) {
      return;
    }
    collectResponse(state, response.method, response.payload, response.isStreamEvent);
    if (response.isFinal) {
      response.context.state.delete(STATE_KEY);
      finish(state, response.error);
    }
  }
}

function envEnabled(): boolean {
  // `process` is missing on some runtimes, such as Cloudflare Workers.
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return (env?.[ENABLED_ENV_VAR] ?? 'true').toLowerCase() === 'true';
}

/** Records the error, if any, and ends the call's span. */
function finish(state: CallState, error: unknown): void {
  // A cancelled call was stopped, it didn't fail.
  if (error !== undefined && !isAbort(error)) {
    if (state.span.isRecording()) {
      const message = error instanceof Error ? error.message : String(error);
      state.span.setStatus({ code: SpanStatusCode.ERROR, message });
    }
    state.set(ERROR_TYPE, errorType(error));
  }
  state.end();
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Returns 'http' or 'grpc' for a transport's server span, else undefined. The
 * API does not expose a span's kind or attributes, so they are read from the
 * SDK's span when present.
 */
function transportKind(span: Span | undefined): 'http' | 'grpc' | undefined {
  if (!span?.isRecording()) {
    return undefined;
  }
  const { kind, attributes = {} } = span as Span & { kind?: SpanKind; attributes?: Attributes };
  if (kind !== SpanKind.SERVER) {
    return undefined;
  }
  if ((attributes['rpc.system.name'] ?? attributes['rpc.system']) === 'grpc') {
    return 'grpc';
  }
  if ('http.request.method' in attributes || 'http.method' in attributes) {
    return 'http';
  }
  return undefined;
}

/**
 * Returns the context to start a standalone server span in: the active one
 * when a span is already active, else the caller's trace context read from
 * the request headers.
 */
function parentContext(request: ServerRequest): Context {
  const active = context.active();
  if (trace.getSpanContext(active)) {
    return active;
  }
  const headers = request.context.state.get(STATE_HEADERS_KEY);
  return headers ? propagation.extract(active, headers) : active;
}
