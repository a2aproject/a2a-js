/**
 * Shared Server-Sent Events (SSE) utilities for both JSON-RPC and REST
 * transports.
 */

// ============================================================================
// SSE Headers
// ============================================================================

/** Standard HTTP headers for SSE streaming responses. */
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no', // Disable buffering in nginx
} as const;

// ============================================================================
// SSE Event Types
// ============================================================================

/** A parsed SSE event with type and data. */
export interface SseEvent {
  type: string;
  data: string;
}

// ============================================================================
// SSE Event Formatting (Server-side)
// ============================================================================

/**
 * Formats a data event for the SSE protocol.
 *
 * @example
 * ```ts
 * formatSSEEvent({ kind: 'message', text: 'Hello' })
 * // "data: {\"kind\":\"message\",\"text\":\"Hello\"}\n\n"
 * ```
 */
export function formatSSEEvent(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Formats an error event for the SSE protocol, using the `error` event
 * type so clients can distinguish errors from data events.
 *
 * @example
 * ```ts
 * formatSSEErrorEvent({ code: -32603, message: 'Internal error' })
 * // "event: error\ndata: {\"code\":-32603,\"message\":\"Internal error\"}\n\n"
 * ```
 */
export function formatSSEErrorEvent(error: unknown): string {
  return `event: error\ndata: ${JSON.stringify(error)}\n\n`;
}

// ============================================================================
// SSE Event Parsing (Client-side)
// ============================================================================

/**
 * Upper bound on how large a single unterminated line or a single SSE event
 * may grow before {@link parseSseStream} aborts. Measured in UTF-16 code
 * units (JS string length), which equals byte length for ASCII payloads such
 * as JSON-encoded events; memory stays bounded within a small constant
 * factor of this value either way.
 *
 * A2A clients stream from remote, potentially untrusted agent servers.
 * Without this cap a malicious or broken server can stream bytes that never
 * form a complete line — or `data:` lines whose blank-line terminator never
 * arrives — growing an in-memory buffer without limit until the client
 * process exhausts memory (CWE-400, uncontrolled resource consumption).
 *
 * Realistic A2A events (Message/Task JSON) are KB-scale, and large files
 * should be referenced via `FileWithUri` parts rather than inlined, so the
 * 4 MiB default (matching gRPC's default max message size) leaves ample
 * headroom. Callers that must inline larger payloads can raise it via the
 * `maxEventSizeBytes` argument.
 */
export const DEFAULT_MAX_SSE_EVENT_SIZE_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Parses an SSE stream from a `Response`, yielding events as they arrive.
 * Expects well-formed SSE events with single-line JSON data, matching the
 * format produced by {@link formatSSEEvent} and {@link formatSSEErrorEvent}.
 *
 * @param maxEventSizeBytes - Aborts the stream if a single line or event
 *   exceeds this size, bounding memory against a hostile server. Defaults to
 *   {@link DEFAULT_MAX_SSE_EVENT_SIZE_BYTES}.
 */
export async function* parseSseStream(
  response: Response,
  maxEventSizeBytes: number = DEFAULT_MAX_SSE_EVENT_SIZE_BYTES
): AsyncGenerator<SseEvent, void, undefined> {
  if (!response.body) {
    throw new Error('SSE response body is undefined. Cannot read stream.');
  }

  let buffer = '';
  let eventType = 'message';
  let eventData = '';
  // Whether this event has carried a `data` field at all, which is not the
  // same as that field having content: `data:` with an empty value is still
  // a data field. Tracked separately because `eventData` cannot tell the two
  // apart once the value is the empty string.
  let dataSeen = false;
  let skipLeadingLf = false;

  const stream = response.body.pipeThrough(new TextDecoderStream());

  for await (const value of readFrom(stream)) {
    if (value === '') continue;
    // A CR terminates its line immediately. If it ended the previous
    // chunk, consume a following LF as part of the same delimiter.
    buffer += skipLeadingLf && value.startsWith('\n') ? value.substring(1) : value;
    skipLeadingLf = false;
    let lineEndIndex: number;

    while ((lineEndIndex = buffer.search(/[\r\n]/)) >= 0) {
      if (lineEndIndex > maxEventSizeBytes) {
        throw sseSizeError('SSE line', maxEventSizeBytes);
      }
      // SSE permits CRLF, standalone CR, and LF. Preserve whitespace
      // inside field values, and never interpret CRLF as two line breaks.
      const line = buffer.substring(0, lineEndIndex);
      const endsWithCr = buffer[lineEndIndex] === '\r';
      const delimiterLength = endsWithCr && buffer[lineEndIndex + 1] === '\n' ? 2 : 1;
      skipLeadingLf = endsWithCr && lineEndIndex + 1 === buffer.length;
      buffer = buffer.substring(lineEndIndex + delimiterLength);

      if (line === '') {
        // The spec dispatches unless the data buffer is empty, and it makes
        // that test before stripping the trailing newline each `data` field
        // appends. So a lone `data:` leaves the buffer holding "\n" — not
        // empty — and its event is delivered carrying empty data. The buffer
        // is only ever empty when no `data` field was seen at all, which is
        // what dataSeen tracks.
        if (dataSeen) {
          yield { type: eventType, data: eventData };
        }
        // Reset on every blank line, including the one that dispatched
        // nothing: the spec clears both buffers on the early return it takes
        // when the data buffer is empty. Resetting only alongside a dispatch
        // leaves an `event:` from a block that carried no data attached to
        // whatever event comes next, so `event: error\n\ndata: {...}\n\n`
        // delivers the data as `error` rather than as the default type.
        eventData = '';
        eventType = 'message';
        dataSeen = false;
      } else if (line.startsWith(':')) {
        // Comment line per the SSE spec — ignored.
      } else {
        // A non-empty line without a colon is that field name with an empty
        // value, so `data` on its own is a data field rather than a line to
        // drop.
        const colonIndex = line.indexOf(':');
        const field = colonIndex === -1 ? line : line.substring(0, colonIndex);
        const fieldValue =
          colonIndex === -1 ? '' : stripOptionalLeadingSpace(line.substring(colonIndex + 1));

        if (field === 'event') {
          // An empty event-type buffer means the default type, so `event:`
          // with no value resolves to `message` rather than to the empty
          // string. Resolving here keeps the dispatch sites unchanged.
          eventType = fieldValue === '' ? 'message' : fieldValue;
        } else if (field === 'data') {
          // Multiple consecutive `data:` lines within a single event are
          // joined by `\n` per the SSE spec. Some servers (e.g.
          // sse_starlette in a2a-python) pretty-print JSON across lines,
          // so append instead of overwriting. The separator is keyed on
          // dataSeen rather than on eventData being non-empty, so an event
          // whose first data line is empty keeps its leading newline.
          eventData = dataSeen ? `${eventData}\n${fieldValue}` : fieldValue;
          dataSeen = true;
          if (eventData.length > maxEventSizeBytes) {
            throw sseSizeError('SSE event data', maxEventSizeBytes);
          }
        }
      }
    }

    // Same cap for a line that never terminates: the loop above never runs,
    // so the residual buffer would otherwise grow without bound.
    if (buffer.length > maxEventSizeBytes) {
      throw sseSizeError('SSE line', maxEventSizeBytes);
    }
  }

  // Yield any pending event at stream end.
  if (eventData) {
    yield { type: eventType, data: eventData };
  }
}

function sseSizeError(what: string, maxEventSizeBytes: number): Error {
  return new Error(
    `${what} exceeded the maximum allowed size of ${maxEventSizeBytes} bytes. ` +
      `Pass maxEventSizeBytes to raise the limit, or prefer FileWithUri parts for large payloads.`
  );
}

/**
 * Per the SSE spec, the optional single leading space after the field-name
 * colon is consumed by the parser; embedded and trailing whitespace are
 * preserved.
 */
function stripOptionalLeadingSpace(value: string): string {
  return value.startsWith(' ') ? value.substring(1) : value;
}

/**
 * Reads string chunks from a `ReadableStream` using the reader API. We
 * use the manual reader rather than async iteration because the latter is
 * not supported on all runtimes.
 * @see https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream#browser_compatibility
 */
async function* readFrom(stream: ReadableStream<string>): AsyncGenerator<string, void, void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      yield value;
    }
  } finally {
    // `releaseLock()` alone leaves the body un-cancelled, leaking the
    // connection when a consumer breaks/throws early. `.catch()` swallows the
    // rejection cancel() produces on an already-errored stream.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
