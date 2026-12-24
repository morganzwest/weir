// The refresh lock (D-347): two weir processes refreshing at once would present
// the same refresh token twice, and the server would revoke the whole grant (D-264 reuse
// detection). Refreshes take an exclusive lock file first; a lock older than 30 seconds is stale.

import { closeSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { CliError, EXIT } from '../errors';

const LOCK_STALE_MS = 30_000;

export interface LockOptions {
  /** Defaults to Date.now. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Give up after this long (default 35 s, a little over the stale timeout). */
  timeoutMs?: number;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `work` while holding the lock file at `path`. */
export async function withLock<T>(
  path: string,
  work: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const deadline = now() + (options.timeoutMs ?? LOCK_STALE_MS + 5_000);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(path);
          continue;
        }
      } catch {
        // Released between the open and the stat: try again.
        continue;
      }
      if (now() > deadline) {
        throw new CliError(
          EXIT.unavailable,
          `Another weir command is refreshing the session. If none is running, delete ${path}.`,
        );
      }
      await sleep(100);
    }
  }
  try {
    return await work();
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // Already removed as stale by another process.
    }
  }
}
