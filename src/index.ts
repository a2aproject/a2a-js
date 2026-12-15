/**
 * Exports the common types.
 *
 * Use `./client` for the client-only codebase and `./server` for the
 * server-only codebase.
 */

import { Message, Task } from './types/index.js';

export * from './types/index.js';
export {
  AGENT_CARD_PATH,
  HTTP_EXTENSION_HEADER,
  A2A_VERSION_HEADER,
  A2A_PROTOCOL_VERSION,
  A2A_CONTENT_TYPE,
} from './constants.js';
export { Extensions, type ExtensionURI } from './extensions.js';
export {
  generateAgentCardSignature,
  verifyAgentCardSignature,
  canonicalizeAgentCard,
  CanonicalizationError,
  DEFAULT_ALLOWED_ALGORITHMS,
  MAX_AGENT_CARD_SIGNATURES,
  type AgentCardSignatureGenerator,
  type AgentCardSignatureVerifier,
  type VerifyAgentCardSignatureOptions,
} from './signature.js';

export type SendMessageResult = Message | Task;

export {
  SSE_HEADERS,
  formatSSEEvent,
  formatSSEErrorEvent,
  parseSseStream,
  type SseEvent,
} from './sse_utils.js';
