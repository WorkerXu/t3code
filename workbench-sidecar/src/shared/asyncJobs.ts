export interface AsyncJob<T> {
  readonly startedAt: number;
  readonly controller: AbortController;
  done: boolean;
  cancelled: boolean;
  value?: T;
  error?: string;
}

export type AsyncJobResult<T> =
  | { readonly state: "missing" }
  | { readonly state: "pending" }
  | { readonly state: "done"; readonly value: T }
  | { readonly state: "error"; readonly error: string };

export class AsyncJobs {
  readonly #jobs = new Map<string, AsyncJob<unknown>>();
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(options: { readonly now?: () => number; readonly ttlMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? 10 * 60_000;
  }

  start<T>(key: string, run: (signal: AbortSignal) => Promise<T>): void {
    this.#prune();
    if (this.#jobs.has(key)) return;
    const controller = new AbortController();
    const job: AsyncJob<T> = {
      startedAt: this.#now(),
      controller,
      done: false,
      cancelled: false,
    };
    this.#jobs.set(key, job as AsyncJob<unknown>);
    void run(controller.signal)
      .then((value) => {
        if (job.cancelled) return;
        job.value = value;
        job.done = true;
      })
      .catch((error: unknown) => {
        if (job.cancelled) return;
        job.error =
          error instanceof Error
            ? `${"code" in error && typeof error.code === "string" ? `${error.code}: ` : ""}${error.message}`
            : "internal_error";
        job.done = true;
      });
  }

  result<T>(key: string): AsyncJobResult<T> {
    this.#prune();
    const job = this.#jobs.get(key);
    if (!job || job.cancelled) return { state: "missing" };
    if (!job.done) return { state: "pending" };
    if (job.error) return { state: "error", error: job.error };
    return { state: "done", value: job.value as T };
  }

  cancel(key: string): boolean {
    const job = this.#jobs.get(key);
    if (!job) return false;
    job.cancelled = true;
    job.done = true;
    job.controller.abort(new DOMException("Job cancelled.", "AbortError"));
    this.#jobs.delete(key);
    return true;
  }

  clear(key: string): void {
    this.#jobs.delete(key);
  }

  clearAll(): void {
    for (const job of this.#jobs.values()) {
      job.cancelled = true;
      job.done = true;
      job.controller.abort(new DOMException("Job cancelled.", "AbortError"));
    }
    this.#jobs.clear();
  }

  #prune(): void {
    const cutoff = this.#now() - this.#ttlMs;
    for (const [key, job] of this.#jobs) {
      if (job.startedAt < cutoff) {
        job.controller.abort(new DOMException("Job expired.", "AbortError"));
        this.#jobs.delete(key);
      }
    }
  }
}
