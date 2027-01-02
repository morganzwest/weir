// Bounds how many isolates run at once (D-100). isolated-vm's memory limit is a guideline: many
// small objects can take up to about three and a half times it, so the container's memory limit must
// cover `concurrency x 3.5 x 128 MB` plus Node itself. Requests beyond the limit wait in a short queue;
// when the queue is full or the wait is too long the caller gets `busy` and retries later.

type Release = () => void;

export type LimiterOptions = {
  concurrency: number;
  /** Requests allowed to wait for a slot. */
  maxQueue: number;
  /** Longest wait for a slot, in milliseconds. */
  maxWaitMs: number;
};

export type Limiter = {
  /** Resolves with a release function, or `undefined` when no slot came free in time. */
  acquire(): Promise<Release | undefined>;
  readonly active: number;
  readonly waiting: number;
};

export function createLimiter(options: LimiterOptions): Limiter {
  let active = 0;
  const queue: { grant: (release: Release) => void; timer: NodeJS.Timeout }[] = [];

  const makeRelease = (): Release => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.grant(makeRelease());
      } else {
        active -= 1;
      }
    };
  };

  return {
    acquire() {
      if (active < options.concurrency) {
        active += 1;
        return Promise.resolve(makeRelease());
      }
      if (queue.length >= options.maxQueue) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const entry = {
          grant: (release: Release) => resolve(release),
          timer: setTimeout(() => {
            const index = queue.indexOf(entry);
            if (index !== -1) queue.splice(index, 1);
            resolve(undefined);
          }, options.maxWaitMs),
        };
        queue.push(entry);
      });
    },
    get active() {
      return active;
    },
    get waiting() {
      return queue.length;
    },
  };
}
