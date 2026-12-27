import { MAX_IN_FLIGHT } from "../protocol";

/** Thrown into iterations that send another request after the end of the test. */
export class Closed extends Error {}

/**
 * The requests a runner has in flight. More than MAX_IN_FLIGHT would wait inside the Workers runtime,
 * where the wait would be measured as response time.
 */
export class Slots {
  active = 0;

  constructor(readonly limit = MAX_IN_FLIGHT) {}

  #closed = false;
  #waiting: { resolve: () => void; reject: (reason: Error) => void }[] = [];

  /** How many iterations can start and send their first request at once. */
  get free() { return this.#waiting.length ? 0 : this.limit - this.active; }
  get closed() { return this.#closed; }

  /** Returns nothing when there is a slot at once, so that the request starts in the same tick. */
  take(): Promise<void> | undefined {
    if (this.#closed) throw new Closed();
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    return new Promise((resolve, reject) => { this.#waiting.push({ resolve, reject }); });
  }

  release() {
    const next = this.#waiting.shift();
    if (next) next.resolve();
    else this.active--;
  }

  /** No request starts from here on. Those in flight go on. */
  close() {
    this.#closed = true;
    for (const { reject } of this.#waiting.splice(0)) reject(new Closed());
  }
}
