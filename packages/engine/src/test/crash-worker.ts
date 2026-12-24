// A real engine worker process for the crash test (crash.int.test.ts, BUILD_PLAN T2.4 Accept):
// pg-boss with the run workers, and a `code` handler that appends every execution to a file
// (`<nodeId> <attempt> <idempotency key>`). With CRASH_AT=<nodeId> the handler for that node
// writes `hang <nodeId>` and never returns, so the test can kill the process mid-step.
//
// Environment: APP_URL, OWNER_URL, EXECUTIONS_FILE, optional CRASH_AT.

import { appendFileSync } from 'node:fs';
import { closeDatabase, configureDatabase, ensureQueues } from '@weir/db';
import { QUEUE_DEFINITIONS, QUEUE_NAMES } from '@weir/schemas';
import { PgBoss } from 'pg-boss';
import { systemClock, systemRandom } from '../clock';
import type { HandlerRegistry } from '../types';
import { registerRunWorkers } from '../workers';

const appUrl = process.env.APP_URL ?? '';
const ownerUrl = process.env.OWNER_URL ?? '';
const file = process.env.EXECUTIONS_FILE ?? '';
const crashAt = process.env.CRASH_AT;

await configureDatabase({ appUrl, ownerUrl });

const handlers: HandlerRegistry = {
  code: {
    // A short time limit keeps the lease of an interrupted attempt short (limit + grace).
    timeoutMs: () => 2_000,
    run: async (node, _run, deps) => {
      appendFileSync(file, `${node.id} ${deps.attempt} ${deps.idempotencyKey}\n`);
      if (node.id === crashAt) {
        appendFileSync(file, `hang ${node.id}\n`);
        await new Promise(() => {}); // the process is killed here
      }
      return { kind: 'completed', output: { node: node.id } };
    },
  },
};

const boss = new PgBoss({
  connectionString: appUrl,
  schema: 'pgboss',
  createSchema: false,
  superviseIntervalSeconds: 1,
  monitorIntervalSeconds: 1,
  useListenNotify: true,
});
boss.on('error', () => {});
await boss.start();
// pg-boss's minimum heartbeat, so the dead worker's job is noticed within seconds.
await ensureQueues(
  boss,
  QUEUE_DEFINITIONS.map((d) =>
    d.name === QUEUE_NAMES.runAdvance ? { ...d, heartbeatSeconds: 10 } : d,
  ),
);
await registerRunWorkers(
  boss,
  { clock: systemClock, random: systemRandom, handlers, leaseGraceMs: 1_000 },
  { advanceConcurrency: 2 },
);
appendFileSync(file, 'ready\n');

process.once('SIGTERM', () => {
  void boss
    .stop({ graceful: true, timeout: 5_000, close: true })
    .then(() => closeDatabase())
    .then(() => process.exit(0));
});
