/**
 * Lightweight High-Speed In-Memory TTL Cache with Namespace Invalidation
 * Zero external dependencies — safe for single-node & Docker deployments.
 */

class FastCache {
  constructor(maxEntries = 2000) {
    this.store = new Map();
    this.maxEntries = maxEntries;
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value, ttlMs = 60 * 1000) {
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      // Evict oldest entry (Map preserves insertion order)
      const firstKey = this.store.keys().next().value;
      if (firstKey !== undefined) {
        this.store.delete(firstKey);
      }
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  delete(key) {
    this.store.delete(key);
  }

  invalidatePrefix(prefix) {
    if (!prefix) {
      this.store.clear();
      return;
    }
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }

  clear() {
    this.store.clear();
  }
}

const appCache = new FastCache(3000);

module.exports = {
  FastCache,
  appCache,
};
