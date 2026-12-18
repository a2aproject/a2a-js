import { A2AError } from '../../errors/index.js';
import { TaskState } from '../../types/pb/a2a.js';
import { taskStateToJSON } from '../../types/protojson.js';

/** Attribute keys from the A2A semantic conventions. */
export const A2A_METHOD_NAME = 'a2a.method.name';
export const A2A_PROTOCOL_VERSION = 'a2a.protocol.version';
export const A2A_TENANT = 'a2a.tenant';
export const A2A_MESSAGE_ID = 'a2a.message.id';
export const A2A_MESSAGE_REFERENCE_TASK_IDS = 'a2a.message.reference_task_ids';
export const A2A_TASK_ID = 'a2a.task.id';
export const A2A_TASK_STATE = 'a2a.task.state';
export const GEN_AI_CONVERSATION_ID = 'gen_ai.conversation.id';
export const GEN_AI_AGENT_NAME = 'gen_ai.agent.name';
export const GEN_AI_AGENT_DESCRIPTION = 'gen_ai.agent.description';
export const GEN_AI_AGENT_VERSION = 'gen_ai.agent.version';
export const ERROR_TYPE = 'error.type';
export const SERVER_ADDRESS = 'server.address';
export const SERVER_PORT = 'server.port';

/** Returns the conventions' name for a task state, or undefined if it is unset. */
export function taskStateName(state: TaskState | undefined): string | undefined {
  if (
    state === undefined ||
    state === TaskState.TASK_STATE_UNSPECIFIED ||
    state === TaskState.UNRECOGNIZED
  ) {
    return undefined;
  }
  return taskStateToJSON(state);
}

/**
 * Returns the `error.type` value for an error: the A2A error reason, or the
 * error's class name for anything else.
 */
export function errorType(error: unknown): string {
  if (error instanceof A2AError) {
    return error.reason;
  }
  if (error instanceof Error) {
    return error.constructor.name || error.name;
  }
  return '_OTHER';
}

/** Splits an endpoint into its `server.address` and `server.port`. */
export function hostPort(endpoint: string | undefined): { address?: string; port?: number } {
  if (!endpoint) {
    return {};
  }
  let url: URL;
  try {
    // A gRPC endpoint has no scheme, e.g. 'localhost:50051'.
    url = new URL(endpoint.includes('//') ? endpoint : `grpc://${endpoint}`);
  } catch {
    // Not a host:port endpoint, e.g. the gRPC target 'ipv4:10.0.0.1:50051'.
    return {};
  }
  const address = url.hostname.replace(/^\[(.*)\]$/, '$1') || undefined;
  const port = url.port ? Number(url.port) : undefined;
  return { address, port };
}
