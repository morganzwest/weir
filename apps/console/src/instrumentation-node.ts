import { initTelemetry, span } from '@weir/telemetry';
import { deferExitUntilFlushed } from './exit-after-flush';

/** Upper bound on the telemetry flush after Next has drained (container grace period is 10 s). */
const FLUSH_TIMEOUT_MS = 5_000;

/** Starts OpenTelemetry for the web server process and flushes it on shutdown. */
export async function registerNodeTelemetry(): Promise<void> {
  const telemetry = initTelemetry('weir-console');

  // Next.js handles SIGTERM / SIGINT itself: it drains in-flight requests and then exits. Exiting
  // from here would cut that drain short, so only log the signal, and hold Next's exit until the
  // telemetry (including the drained requests' spans) is flushed. Listening alongside Next's own
  // handler does not change how the process terminates. With NEXT_MANUAL_SIG_HANDLE set, whoever
  // handles the signal calls process.exit() and the flush still runs first.
  const onSignal = (signal: NodeJS.Signals) => {
    telemetry.logger.info({ signal }, 'shutting down; waiting for in-flight requests');
  };
  if (!process.env.NEXT_MANUAL_SIG_HANDLE) {
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  }
  deferExitUntilFlushed(process, { flush: telemetry.shutdown, timeoutMs: FLUSH_TIMEOUT_MS });

  // Startup span: shows the service in the trace backend as soon as it boots.
  await span('web.start', {}, () => undefined);
}
