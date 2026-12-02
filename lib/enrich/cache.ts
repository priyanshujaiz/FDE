/**
 * Small per-instance TTL cache with in-flight de-duplication (E7).
 * An optimisation only: if it's empty (cold start, other instance), callers
 * just do the lookup. Never shared across instances.
 */
export class TtlCache<T> {
  private store = new Map<string, { value: T; expires: number }>();
  private inflight = new Map<string, Promise<T>>();

  constructor(
    private ttlFor: (value: T) => number,
    private maxEntries = 1_000,
    private now: () => number = Date.now,
  ) {}

  async get(key: string, compute: () => Promise<T>): Promise<T> {
    return (await this.lookup(key, compute)).value;
  }

  /** Like get(), but also says whether the value was reused (cache hit or shared in-flight lookup). */
  async lookup(key: string, compute: () => Promise<T>): Promise<{ value: T; hit: boolean }> {
    const hit = this.store.get(key);
    if (hit && hit.expires > this.now()) return { value: hit.value, hit: true };
    if (hit) this.store.delete(key);

    const pending = this.inflight.get(key);
    if (pending) return { value: await pending, hit: true };

    const p = compute()
      .then((value) => {
        if (this.store.size >= this.maxEntries) {
          // Map keeps insertion order: drop the oldest entry.
          this.store.delete(this.store.keys().next().value as string);
        }
        this.store.set(key, { value, expires: this.now() + this.ttlFor(value) });
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return { value: await p, hit: false };
  }
}

export const cacheKey = (domain: string) => domain.trim().toLowerCase().replace(/\.$/, "");
