/**
 * Serialises async work per key within one process.
 *
 * Used so that two concurrent writes to the same resource cannot interleave their
 * read-then-write sequences (which would give wrong `created` flags and wrong `pre_json` in the
 * change log). It does not coordinate between registry instances; see ScyllaRegistryStore.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      // Drop the entry once nobody queued behind us, so the map does not grow without bound.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
