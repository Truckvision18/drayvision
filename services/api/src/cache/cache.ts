/** Minimal string cache. Binary payloads are base64-encoded by callers. */
export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Set only if the key is absent (atomic in Redis): true when this call set it. Used for single-worker locks. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/** In-process LRU-ish cache with TTL. Used in tests and as a fallback when Redis is down. */
export class MemoryCache implements Cache {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string): Promise<string | null> {
    const hit = this.store.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= this.now()) {
      this.store.delete(key);
      return null;
    }
    // refresh recency
    this.store.delete(key);
    this.store.set(key, hit);
    return hit.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    this.store.delete(key);
    this.store.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    // Check and set with NO await in between: atomic within the event loop, like Redis SET NX.
    // (Awaiting get() first let two concurrent callers both "win" a lease or a rate-limit slot.)
    const hit = this.store.get(key);
    if (hit && hit.expiresAt > this.now()) return false;
    if (ttlSeconds <= 0) return false;
    this.store.delete(key);
    this.store.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    return true;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
