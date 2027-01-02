// Engine jobs sent inside a tenant transaction (SPEC §7.2 step 3, CONVENTIONS §6, BUILD_PLAN risk
// R7, D-103). pg-boss writes the job row on the transaction's own connection (its `db` option), so
// a job commits or rolls back with the state that needs it: no orphan jobs, no runs without a job.
//
// The producer is a pg-boss instance that never works jobs: no supervision, no cron, no workers.
// It runs on the weir_app pool of client.ts, so this module opens no connections of its own and
// pg-boss stays the documented exception to withTenant() (CONVENTIONS §6): it reads and writes only
// the `pgboss` schema, and tenant tables stay behind RLS because the pool's sessions carry no
// tenant settings. The engine's workers (apps/engine) use their own instance on the same schema.

import { QUEUE_DEFINITIONS, type QueueDefinition, type QueueName } from '@weir/schemas';
import { type SQL, sql } from 'drizzle-orm';
import { PgBoss } from 'pg-boss';
import { appDatabase, onDatabaseClose, type Tx } from './client';

/** pg-boss's database adapter shape (`executeSql`). */
interface SqlExecutor {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

// Positional parameters ($1, $2, ...) outside quoted text, quoted identifiers, dollar-quoted bodies
// and comments. Group 1 is a dollar-quote tag, group 2 a parameter number.
const SQL_TOKENS =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\d+)/g;

/**
 * Rewrites positional SQL into a Drizzle query: each `$n` outside quotes and comments becomes a
 * bound parameter holding `values[n - 1]`. Exported for its unit test.
 */
export function positionalSql(text: string, values: readonly unknown[] = []): SQL {
  const chunks: SQL[] = [];
  let last = 0;
  for (const match of text.matchAll(SQL_TOKENS)) {
    const param = match[2];
    if (param === undefined) continue;
    const index = Number(param) - 1;
    if (index < 0 || index >= values.length) {
      throw new RangeError(`The statement uses $${param} but has ${values.length} values.`);
    }
    // sql.param, not an interpolation: Drizzle would expand an array into a list of parameters.
    chunks.push(sql.raw(text.slice(last, match.index)), sql`${sql.param(values[index])}`);
    last = match.index + match[0].length;
  }
  chunks.push(sql.raw(text.slice(last)));
  return sql.join(chunks);
}

/** pg-boss adapter that runs statements in `tx` (inside withTenant()). */
function transactionExecutor(tx: Tx): SqlExecutor {
  return {
    async executeSql(text, values) {
      const result = await tx.execute(positionalSql(text, values ?? []));
      return { rows: result.rows as Record<string, unknown>[] };
    },
  };
}

/** Options of one job (SPEC §7.3): delay and de-duplication. */
export interface JobSendOptions {
  /** Not before this time (pg-boss `startAfter`). */
  startAfter?: Date;
  /** At most one queued or active job with this key per queue (pg-boss `singletonKey`). */
  singletonKey?: string;
}

/** Sends engine jobs in the caller's transaction. */
export interface JobQueue {
  /**
   * Inserts a job on `tx`'s connection: it becomes visible to workers only if `tx` commits.
   * Returns the job ID, or null when a singleton key suppressed it.
   */
  send(
    tx: Tx,
    queue: QueueName,
    data: Record<string, unknown>,
    options?: JobSendOptions,
  ): Promise<string | null>;
  /**
   * Makes sure a job with `singletonKey` is queued to start no later than `startAfter` (now when
   * omitted), on `tx`'s connection (D-114). On a `short` queue a plain send is dropped while the key
   * already has a queued job, so this moves that job earlier instead: the earliest wake-up wins,
   * a later one never pushes it back. Returns the ID of the job that will run; never null.
   */
  schedule(
    tx: Tx,
    queue: QueueName,
    data: Record<string, unknown>,
    options: { singletonKey: string; startAfter?: Date },
  ): Promise<string>;
  /** Deletes the queued (not yet active) jobs of `queue` with `singletonKey`; returns how many. */
  cancelQueued(tx: Tx, queue: QueueName, singletonKey: string): Promise<number>;
}

/** Thrown when `schedule` could neither send a job nor move the queued one (D-114). */
export class JobScheduleError extends Error {
  override readonly name = 'JobScheduleError';
}

/** Attempts of `schedule`: the queued job can turn active between the send and the move. */
const SCHEDULE_ATTEMPTS = 3;

/** The pg-boss queue options for a definition. */
export function pgBossQueueOptions(definition: QueueDefinition) {
  return {
    retryLimit: definition.retryLimit,
    retryDelay: definition.retryDelaySeconds,
    retryBackoff: definition.retryBackoff,
    // pg-boss refuses a maximum delay on a queue without backoff.
    ...(definition.retryBackoff ? { retryDelayMax: definition.retryDelayMaxSeconds } : {}),
    expireInSeconds: definition.expireInSeconds,
    ...(definition.policy ? { policy: definition.policy } : {}),
    ...(definition.notify ? { notify: true } : {}),
    ...(definition.heartbeatSeconds ? { heartbeatSeconds: definition.heartbeatSeconds } : {}),
  };
}

/** Creates every queue of `definitions` that does not exist yet (pg-boss `createQueue` is idempotent). */
export async function ensureQueues(
  boss: Pick<PgBoss, 'createQueue'>,
  definitions: readonly QueueDefinition[] = QUEUE_DEFINITIONS,
): Promise<void> {
  for (const definition of definitions) {
    await boss.createQueue(definition.name, pgBossQueueOptions(definition));
  }
}

let producer: Promise<PgBoss> | undefined;

async function startProducer(): Promise<PgBoss> {
  const pool = (await appDatabase()).$client;
  const boss = new PgBoss({
    db: {
      // Values only when there are any, so pg-boss's multi-statement migrations use the simple
      // query protocol.
      executeSql: (text: string, values?: unknown[]) =>
        values && values.length > 0 ? pool.query(text, values) : pool.query(text),
    },
    schema: 'pgboss',
    // weir_app cannot create schemas; infra/postgres/init/00-roles.sql creates `pgboss` for it.
    createSchema: false,
    // Producer only: maintenance, cron and workers belong to the engine.
    supervise: false,
    schedule: false,
  });
  // Background failures (queue cache refresh) are retried by pg-boss; never crash the process.
  boss.on('error', (error: Error) => {
    process.emitWarning(`Job queue producer error: ${error.message}`);
  });
  await boss.start();
  await ensureQueues(boss);
  return boss;
}

/** The started producer, shared by the process. A failed start is retried on the next call. */
function producerBoss(): Promise<PgBoss> {
  if (!producer) {
    const starting = startProducer();
    producer = starting;
    starting.catch(() => {
      if (producer === starting) producer = undefined;
    });
  }
  return producer;
}

onDatabaseClose(async () => {
  const current = producer;
  producer = undefined;
  if (!current) return;
  const boss = await current.catch(() => undefined);
  await boss?.stop({ graceful: false, close: false });
});

/**
 * Starts the process's job producer if it has not started yet (D-180). Call it before opening a
 * transaction that sends jobs while holding a contended lock: the first start runs pg-boss's own
 * queries on the weir_app pool, so starting inside such a transaction, with every other pooled
 * connection waiting for that lock, deadlocks the pool (T8.3 chaos run: 25 concurrent first
 * publishes hung the api for good).
 */
export async function startJobQueue(): Promise<void> {
  await producerBoss();
}

/**
 * Deletes every job of `queue`, also one a worker had started (ADR 0006 section 6: after a restore).
 * Only for queues whose jobs are the whole record of the work, with the engine stopped.
 */
export async function clearQueue(queue: QueueName): Promise<void> {
  const boss = await producerBoss();
  await boss.deleteAllJobs(queue);
}

/**
 * The process's job producer on the weir_app pool. pg-boss starts (and migrates its schema) on
 * the first send, not at import, so processes that never route an event never touch it.
 */
export const jobQueue: JobQueue = {
  async send(tx, queue, data, options = {}) {
    const boss = await producerBoss();
    return boss.send(queue, data, {
      db: transactionExecutor(tx),
      ...(options.startAfter ? { startAfter: options.startAfter } : {}),
      ...(options.singletonKey ? { singletonKey: options.singletonKey } : {}),
    });
  },

  async schedule(tx, queue, data, { singletonKey, startAfter }) {
    const boss = await producerBoss();
    const db = transactionExecutor(tx);
    for (let attempt = 0; attempt < SCHEDULE_ATTEMPTS; attempt += 1) {
      const id = await boss.send(queue, data, {
        db,
        singletonKey,
        ...(startAfter ? { startAfter } : {}),
      });
      if (id) return id;
      // Suppressed: the key already has a queued job. Move it earlier when it starts later.
      const [pending] = (await boss.findJobs(queue, { key: singletonKey, queued: true, db }))
        .filter((job) => job.state === 'created')
        // Drizzle hands timestamps back as text on this connection, whatever pg-boss's type says.
        .map((job) => ({ id: job.id, at: new Date(job.startAfter).getTime() }))
        .sort((a, b) => a.at - b.at);
      // Gone between the send and the find (it turned active): send again.
      if (!pending) continue;
      if (startAfter && pending.at <= startAfter.getTime()) return pending.id;
      // 0 means "now" to pg-boss's update (the database clock, like a send without startAfter).
      const moved = await boss.update(queue, undefined, {
        id: pending.id,
        startAfter: startAfter ?? 0,
        db,
      });
      if (moved.updated > 0) return pending.id;
    }
    throw new JobScheduleError(`Could not schedule a ${queue} job for ${singletonKey}.`);
  },

  async cancelQueued(tx, queue, singletonKey) {
    const boss = await producerBoss();
    const db = transactionExecutor(tx);
    const ids = (await boss.findJobs(queue, { key: singletonKey, queued: true, db })).map(
      (job) => job.id,
    );
    if (ids.length === 0) return 0;
    const result = await boss.deleteJob(queue, ids, { db });
    return result.affected;
  },
};
