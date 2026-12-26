export class TtlCache<T> {
  readonly #entries = new Map<string, { expiresAt: number; value: T }>();
  readonly #ttlMs: number;
  readonly #maximumEntries: number;
  constructor(ttlMs: number, maximumEntries = 128) { this.#ttlMs = ttlMs; this.#maximumEntries = maximumEntries; }

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    const now = Date.now();
    for (const [id, entry] of this.#entries) if (entry.expiresAt <= now) this.#entries.delete(id);
    this.#entries.delete(key);
    if (this.#entries.size >= this.#maximumEntries) this.#entries.delete(this.#entries.keys().next().value!);
    this.#entries.set(key, { expiresAt: now + this.#ttlMs, value });
  }
}

type Pending<T> = { controller: AbortController; promise: Promise<T>; subscribers: number };

// Only overlap is shared. The caller still owns validation and successful-result caching.
export class InFlight<T> {
  readonly #pending = new Map<string, Pending<T>>();

  async run(key: string, signal: AbortSignal | undefined, load: (shared: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    let pending = this.#pending.get(key);
    if (!pending) {
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return load(controller.signal);
      }).finally(() => {
        if (this.#pending.get(key)?.controller === controller) this.#pending.delete(key);
      });
      pending = { controller, promise, subscribers: 0 };
      this.#pending.set(key, pending);
    }
    const job = pending;
    job.subscribers++;
    if (!signal) return job.promise;
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        if (--job.subscribers === 0) {
          if (this.#pending.get(key) === job) this.#pending.delete(key);
          job.controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", cancel, { once: true });
      job.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  }
}
