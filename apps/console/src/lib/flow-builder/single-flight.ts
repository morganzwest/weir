// One in-flight call at a time (Phase 5+6 review): a second call while the first is still running
// gets the first call's promise instead of nothing, so "Publish" and "Run test" wait for a save
// that the autosave or a click already started rather than closing silently.

/** Wraps `run` so concurrent calls share the pending promise; the next call after it settles runs again. */
export function singleFlight<A extends unknown[], T>(
  run: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  let pending: Promise<T> | null = null;
  return (...args: A) => {
    if (pending) return pending;
    const promise = run(...args).finally(() => {
      if (pending === promise) pending = null;
    });
    pending = promise;
    return promise;
  };
}
