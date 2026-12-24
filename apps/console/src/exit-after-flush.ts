// Next.js owns graceful shutdown of the web server: on SIGTERM / SIGINT it stops accepting
// connections, finishes in-flight requests, then calls process.exit() (start-server.js, unless
// NEXT_MANUAL_SIG_HANDLE is set). Telemetry must flush after that drain, so the spans of the
// drained requests are exported too, and before the process ends. This defers the exit Next asks
// for until the flush settles, bounded by a timeout.

type ExitCode = number | string | null | undefined;

/** The part of `process` this module touches (lets tests pass a fake). */
export interface ExitingProcess {
  exit: (code?: ExitCode) => never;
}

export type DeferExitOptions = {
  /** Flushes and stops telemetry. Errors are swallowed: they must not block the exit. */
  flush: () => Promise<void>;
  /** Exit anyway after this long, so a hung exporter cannot outlast the stop grace period. */
  timeoutMs: number;
};

/**
 * Wraps `proc.exit` so that the first call runs `flush` (bounded by `timeoutMs`) and then exits
 * with the requested code. A second call while flushing exits at once, like a second Ctrl+C.
 */
export function deferExitUntilFlushed(
  proc: ExitingProcess,
  { flush, timeoutMs }: DeferExitOptions,
): void {
  const exit = proc.exit.bind(proc);
  let flushing = false;

  const deferredExit = (code?: ExitCode): void => {
    if (flushing) {
      exit(code);
      return;
    }
    flushing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Not unref'd: the pending exit must keep the process alive until it runs.
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    void Promise.race([flush().catch(() => undefined), timedOut]).finally(() => {
      clearTimeout(timer);
      exit(code);
    });
  };
  proc.exit = deferredExit as ExitingProcess['exit'];
}
