/**
 * @fileoverview The one eviction rule of this service's caches: a string-keyed map bounded by the
 * weight of what it holds, which drops the entries used longest ago.
 * @module services/edgar/lru-map
 */

/**
 * A string-keyed map keeping the entries used most recently — a read or a write is a use —
 * whose weights sum to at most `limit`: a write past it drops the entries used longest ago,
 * and an entry heavier than `limit` on its own is not kept. The caches of parsed SEC documents
 * weigh theirs in estimated bytes; a count-bounded map gives each entry a weight of one.
 */
export class LruMap<V> {
  private readonly entries = new Map<string, { value: V; weight: number }>();
  private readonly limit: number;
  private total = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** The value under `key`, which becomes the entry used most recently. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /**
   * Write `value` as the entry used most recently, then drop the least recently used until
   * the weights fit. A value heavier than the limit is not kept and drops only its own key's
   * earlier entry.
   */
  set(key: string, value: V, weight: number): void {
    this.delete(key);
    if (weight > this.limit) return;
    this.entries.set(key, { value, weight });
    this.total += weight;
    for (const [oldest, entry] of this.entries) {
      if (this.total <= this.limit) break;
      this.entries.delete(oldest);
      this.total -= entry.weight;
    }
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    this.total -= entry.weight;
  }
}
