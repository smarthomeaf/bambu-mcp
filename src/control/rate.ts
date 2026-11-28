/**
 * Per-printer spacing for physical commands (SPEC §7: no flooding MQTT).
 * Waits rather than rejects: a second command within the window is delayed.
 */
export class RateLimiter {
  private last = new Map<string, number>();
  private chains = new Map<string, Promise<unknown>>();

  constructor(
    private minIntervalMs = 1000,
    private sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    private now = () => Date.now(),
  ) {}

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const wait = (this.last.get(key) ?? -Infinity) + this.minIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
        try {
          return await fn();
        } finally {
          this.last.set(key, this.now());
        }
      });
    this.chains.set(key, next);
    return next;
  }
}
