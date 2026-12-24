// Engine lifecycle: start pg-boss, register the queue workers (run.start, run.advance and
// run.timeout from T2.4; agent.turn and others later, SPEC §7.3), report health, stop gracefully
// (active jobs finish, then the database pools close).

import type { Logger } from '@weir/telemetry';
import { span } from '@weir/telemetry';

/** The part of PgBoss the lifecycle uses (lets tests pass a fake). */
export interface QueueBackend {
  start(): Promise<unknown>;
  stop(options: { graceful: boolean; timeout: number; close: boolean }): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

type EngineState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

export type EngineOptions = {
  boss: QueueBackend;
  logger: Logger;
  /** How long stop() lets active jobs finish before pg-boss gives up on them. */
  shutdownTimeoutMs: number;
  /** Creates queues and starts workers once pg-boss runs; the engine is healthy only after it. */
  registerWorkers?: () => Promise<void>;
  /** Runs after pg-boss stopped (no job is active any more): close database pools. */
  onStopped?: () => Promise<void>;
};

export type Engine = {
  readonly state: EngineState;
  isHealthy(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
};

export function createEngine({
  boss,
  logger,
  shutdownTimeoutMs,
  registerWorkers,
  onStopped,
}: EngineOptions): Engine {
  let state: EngineState = 'idle';
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  // A function, so the check after `await` reads the live state rather than a narrowed copy.
  const isStarting = () => state === 'starting';

  // pg-boss reports background failures (maintenance, lost connections) as events; it retries
  // on its own, so log and keep running.
  boss.on('error', (error) => logger.error({ err: error }, 'pg-boss error'));

  return {
    get state() {
      return state;
    },
    isHealthy: () => state === 'running',
    async start() {
      if (state !== 'idle') throw new Error(`Engine cannot start from state ${state}.`);
      state = 'starting';
      starting = span('engine.start', {}, async () => {
        await boss.start();
        // Not when stop() already began: no new workers on a stopping engine.
        if (isStarting()) await registerWorkers?.();
      });
      await starting;
      // stop() may have run while pg-boss was starting (SIGTERM during boot). It owns the state
      // from then on: never flip a stopping or stopped engine back to running.
      if (!isStarting()) return;
      state = 'running';
      logger.info('engine started');
    },
    stop() {
      stopping ??= (async () => {
        const pendingStart = isStarting() ? starting : undefined;
        state = 'stopping';
        logger.info({ timeoutMs: shutdownTimeoutMs }, 'engine stopping; waiting for active jobs');
        // Let an in-flight boss.start() settle first, so stop() does not race it. A start failure
        // is reported by start() itself.
        if (pendingStart) await pendingStart.catch(() => undefined);
        await boss.stop({ graceful: true, timeout: shutdownTimeoutMs, close: true });
        await onStopped?.();
        state = 'stopped';
        logger.info('engine stopped');
      })();
      return stopping;
    },
  };
}
