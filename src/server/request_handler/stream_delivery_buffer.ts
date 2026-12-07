type StreamBufferEntry<Item> = { kind: 'value'; value: Item } | { kind: 'error'; error: unknown };

/**
 * Single-producer / single-consumer FIFO buffer decoupling an execution's
 * persistence loop from the public `sendMessageStream` and `resubscribe`
 * async generators. Closing the consumer early (`break` / `return()`) discards
 * unread items and turns subsequent pushes into no-ops while allowing the
 * persistence drain to complete independently.
 */
export class StreamDeliveryBuffer<Item> {
  private readonly queue: StreamBufferEntry<Item>[] = [];
  private wakeConsumer?: () => void;
  private finished = false;
  private consumerClosed = false;

  public isFinished(): boolean {
    return this.finished;
  }

  public isConsumerClosed(): boolean {
    return this.consumerClosed;
  }

  public pushValue(value: Item): void {
    if (this.consumerClosed || this.finished) {
      return;
    }
    this.queue.push({ kind: 'value', value });
    this._notify();
  }

  public pushError(error: unknown): void {
    if (this.consumerClosed || this.finished) {
      return;
    }
    this.queue.push({ kind: 'error', error });
    this._notify();
  }

  public finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this._notify();
  }

  public closeConsumer(): void {
    if (this.consumerClosed) {
      return;
    }
    this.consumerClosed = true;
    this.queue.length = 0;
    this._notify();
  }

  public async *items(): AsyncGenerator<Item, void, undefined> {
    while (!this.consumerClosed) {
      if (this.queue.length > 0) {
        const entry = this.queue.shift()!;
        if (entry.kind === 'error') {
          throw entry.error;
        }
        yield entry.value;
      } else if (this.finished) {
        break;
      } else {
        await new Promise<void>((resolve) => {
          this.wakeConsumer = resolve;
        });
      }
    }
  }

  private _notify(): void {
    if (this.wakeConsumer) {
      const wake = this.wakeConsumer;
      this.wakeConsumer = undefined;
      wake();
    }
  }
}
