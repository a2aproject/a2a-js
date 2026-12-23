import type { AttributeValue, Span } from '@opentelemetry/api';
import { A2A_TASK_ID, A2A_TASK_STATE, GEN_AI_CONVERSATION_ID } from './semconv.js';

/** Tracks whether a call carried exactly one distinct value. */
export class UniqueValue {
  private value?: string;
  private isUnique = true;

  /** Records a value, skipping empty ones. */
  add(value: string | undefined): void {
    if (!value) {
      return;
    }
    if (this.value === undefined) {
      this.value = value;
    } else if (value !== this.value) {
      this.isUnique = false;
    }
  }

  /** Returns the single value seen, or undefined if none or several were. */
  get(): string | undefined {
    return this.isUnique ? this.value : undefined;
  }
}

/**
 * A call's span, and the attributes the conventions set only when the call
 * carried a single value.
 */
export class CallState {
  readonly taskId = new UniqueValue();
  readonly contextId = new UniqueValue();
  readonly taskState = new UniqueValue();

  /**
   * @param span The call's span.
   * @param isOwned False when the span belongs to a transport instrumentation,
   *   which ends it.
   */
  constructor(
    readonly span: Span,
    readonly isOwned = true
  ) {}

  /** Sets an attribute, unless the span has already ended. */
  set(key: string, value: AttributeValue): void {
    if (this.span.isRecording()) {
      this.span.setAttribute(key, value);
    }
  }

  /** Sets the attributes left with a single value, then ends the span if owned. */
  end(): void {
    for (const [key, tracked] of [
      [A2A_TASK_ID, this.taskId],
      [GEN_AI_CONVERSATION_ID, this.contextId],
      [A2A_TASK_STATE, this.taskState],
    ] as const) {
      const value = tracked.get();
      if (value !== undefined) {
        this.set(key, value);
      }
    }
    if (this.isOwned) {
      this.span.end();
    }
  }
}
