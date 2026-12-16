/**
 * Keeps `TaskMessageUpdateEvent` frames in generation order on one stream.
 *
 * A client message is saved under the task write lock and announced while the
 * lock is still held. A request draining the same task may have saved an event
 * just before it and not delivered it yet, or be waiting for the lock and save
 * one just after. While the stream says such an event may be in flight
 * (`busy`), updates are held; {@link before} then releases the ones older than
 * the event being delivered, and {@link flush} the rest.
 */
export class MessageUpdateSequencer<T> {
  private readonly held: { generation: number; item: T }[] = [];
  private lastGeneration: number | undefined;

  constructor(private readonly deliver: (item: T) => void) {}

  /** Delivers `item` now, or holds it while an earlier event may be undelivered. */
  offer(generation: number, item: T, busy: boolean): void {
    if (busy) {
      this.held.push({ generation, item });
    } else if (this.isNew(generation)) {
      this.deliver(item);
    }
  }

  /**
   * Call before delivering an event with `generation`. Delivers the held
   * updates older than it, and drops one it already covers: a Task snapshot
   * loaded after the message was saved has the same generation.
   */
  before(generation: number | undefined): void {
    if (generation === undefined) {
      return;
    }
    while (this.held.length > 0 && this.held[0].generation <= generation) {
      const { generation: held, item } = this.held.shift()!;
      if (held < generation && this.isNew(held)) {
        this.deliver(item);
      }
    }
    this.lastGeneration = Math.max(this.lastGeneration ?? generation, generation);
  }

  /** Delivers every held update; call once no earlier event can be in flight. */
  flush(): void {
    while (this.held.length > 0) {
      const { generation, item } = this.held.shift()!;
      if (this.isNew(generation)) {
        this.deliver(item);
      }
    }
  }

  private isNew(generation: number): boolean {
    if (this.lastGeneration !== undefined && generation <= this.lastGeneration) {
      return false;
    }
    this.lastGeneration = generation;
    return true;
  }
}
