import type { AgentCard, TaskState } from '../../types/pb/a2a.js';
import type { A2AMethodName, ClientRequest, ServerRequest } from '../types.js';
import type { CallState } from './call_state.js';
import {
  A2A_MESSAGE_ID,
  A2A_MESSAGE_REFERENCE_TASK_IDS,
  A2A_PROTOCOL_VERSION,
  A2A_TENANT,
  GEN_AI_AGENT_DESCRIPTION,
  GEN_AI_AGENT_NAME,
  GEN_AI_AGENT_VERSION,
  SERVER_ADDRESS,
  SERVER_PORT,
  hostPort,
  taskStateName,
} from './semconv.js';

/**
 * Task and context IDs of a ListTasks call describe the listed tasks, not the
 * call, so they are never reported for it.
 */
const SKIP_TASK_ATTRIBUTES: ReadonlySet<A2AMethodName> = new Set(['ListTasks']);

/**
 * Methods whose request `id` is the task ID. Elsewhere `id` can name something
 * else, e.g. a push notification config.
 */
const ID_IS_TASK_ID: ReadonlySet<A2AMethodName> = new Set([
  'GetTask',
  'CancelTask',
  'SubscribeToTask',
]);

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null ? (value as Fields) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Sets the attributes of an outgoing request. */
export function setClientRequestAttributes(state: CallState, request: ClientRequest): void {
  setRequestAttributes(state, request.method, request.payload, request.agentCard);
  const tenant = text(fields(request.payload)?.tenant);
  if (tenant) {
    state.set(A2A_TENANT, tenant);
  }
  if (request.protocolVersion) {
    state.set(A2A_PROTOCOL_VERSION, request.protocolVersion);
  }
  const { address, port } = hostPort(request.endpoint);
  if (address) {
    state.set(SERVER_ADDRESS, address);
  }
  if (port !== undefined) {
    state.set(SERVER_PORT, port);
  }
}

/** Sets the attributes of an incoming request. */
export function setServerRequestAttributes(state: CallState, request: ServerRequest): void {
  setRequestAttributes(state, request.method, request.payload, request.agentCard);
  if (request.context.tenant) {
    state.set(A2A_TENANT, request.context.tenant);
  }
  state.set(A2A_PROTOCOL_VERSION, request.context.requestedVersion);
}

/**
 * Records the task attributes a response carries. The task state is recorded
 * for unary calls only: a stream moves through several states, which no
 * single value describes.
 */
export function collectResponse(
  state: CallState,
  method: A2AMethodName,
  payload: unknown,
  isStreamEvent: boolean
): void {
  if (payload === undefined || SKIP_TASK_ATTRIBUTES.has(method)) {
    return;
  }
  const value = unwrap(payload);
  collectIds(state, value, method);
  if (isStreamEvent) {
    return;
  }
  const status = fields(fields(value)?.status);
  if (status) {
    state.taskState.add(taskStateName(status.state as TaskState));
  }
}

/** Sets the attributes both sides read from a request. */
function setRequestAttributes(
  state: CallState,
  method: A2AMethodName,
  payload: unknown,
  agentCard: AgentCard | undefined
): void {
  if (agentCard) {
    setAgentAttributes(state, agentCard);
  }
  const message = fields(fields(payload)?.message);
  const messageId = text(message?.messageId);
  if (messageId) {
    state.set(A2A_MESSAGE_ID, messageId);
    const references = message?.referenceTaskIds;
    if (Array.isArray(references) && references.length > 0) {
      state.set(A2A_MESSAGE_REFERENCE_TASK_IDS, references as string[]);
    }
  }
  if (!SKIP_TASK_ATTRIBUTES.has(method)) {
    collectIds(state, payload, method);
    if (message) {
      collectIds(state, message, method);
    }
  }
}

function setAgentAttributes(state: CallState, card: AgentCard): void {
  if (card.name) {
    state.set(GEN_AI_AGENT_NAME, card.name);
  }
  if (card.description) {
    state.set(GEN_AI_AGENT_DESCRIPTION, card.description);
  }
  if (card.version) {
    state.set(GEN_AI_AGENT_VERSION, card.version);
  }
}

/** Returns the task, message or event a `SendMessageResponse` or `StreamResponse` wraps. */
function unwrap(payload: unknown): unknown {
  const wrapped = fields(fields(payload)?.payload);
  return wrapped && '$case' in wrapped ? wrapped.value : payload;
}

/** Records the task and context IDs a payload carries. */
function collectIds(state: CallState, payload: unknown, method: A2AMethodName): void {
  const value = fields(payload);
  if (!value) {
    return;
  }
  state.taskId.add(taskId(value, method));
  state.contextId.add(text(value.contextId));
}

/**
 * Returns the task ID a payload carries. Most shapes name it `taskId`. A task
 * and the requests of the methods in `ID_IS_TASK_ID` name it `id`, which
 * elsewhere can identify something else.
 */
function taskId(value: Fields, method: A2AMethodName): string | undefined {
  const id = text(value.taskId);
  if (id) {
    return id;
  }
  const isTask = 'status' in value && 'artifacts' in value;
  return isTask || ID_IS_TASK_ID.has(method) ? text(value.id) : undefined;
}
