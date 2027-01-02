// The pg-boss producer against the real infra/postgres image (D-103, D-104, D-114): `schedule`
// makes the earliest wake-up win on a `short` queue whose singleton key already has a queued job,
// and `cancelQueued` deletes a key's queued jobs, both inside the caller's transaction. The jobs are
// read on the weir_app pool, which owns the `pgboss` schema.

import { QUEUE_NAMES } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, closeDatabase, configureDatabase, type Tx } from './client';
import { clearQueue, jobQueue } from './job-queue';
import { runMigrations } from './migrate';

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function inTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return (await appDatabase()).transaction(fn);
}

let keys = 0;
const nextKey = () => `run_test${++keys}`;

/** Queued (created) jobs of `run.advance` for `key`, with their start times in ms. */
async function queued(key: string): Promise<number[]> {
  const result = await (await appDatabase()).execute(
    sql`select start_after from pgboss.job where name = ${QUEUE_NAMES.runAdvance}
        and singleton_key = ${key} and state = 'created' order by start_after`,
  );
  return result.rows.map((r) => new Date(r.start_after as string).getTime());
}

async function dbNow(): Promise<number> {
  const result = await (await appDatabase()).execute(sql`select now() as now`);
  return new Date(result.rows[0]?.now as string).getTime();
}

const DAY = 86_400_000;

describe('jobQueue.schedule on a short queue (D-114)', () => {
  it('pulls a queued delayed job forward to now for an immediate schedule', async () => {
    const key = nextKey();
    const later = new Date(Date.now() + 3 * DAY);
    await inTx((tx) =>
      jobQueue.send(
        tx,
        QUEUE_NAMES.runAdvance,
        { runId: key },
        { singletonKey: key, startAfter: later },
      ),
    );
    // The plain send is what the engine used to do: suppressed, and nothing noticed.
    const suppressed = await inTx((tx) =>
      jobQueue.send(tx, QUEUE_NAMES.runAdvance, { runId: key }, { singletonKey: key }),
    );
    expect(suppressed).toBeNull();
    expect(await queued(key)).toEqual([later.getTime()]);

    const id = await inTx((tx) =>
      jobQueue.schedule(tx, QUEUE_NAMES.runAdvance, { runId: key }, { singletonKey: key }),
    );
    expect(id).toEqual(expect.any(String));
    const [startAfter, ...rest] = await queued(key);
    expect(rest).toEqual([]);
    expect(startAfter).toBeLessThanOrEqual(await dbNow());
  });

  it('moves a queued job earlier for an earlier time, and never later', async () => {
    const key = nextKey();
    const base = Date.now();
    const at = (ms: number) => new Date(base + ms);
    const schedule = (when: Date) =>
      inTx((tx) =>
        jobQueue.schedule(
          tx,
          QUEUE_NAMES.runAdvance,
          { runId: key },
          { singletonKey: key, startAfter: when },
        ),
      );
    const first = await schedule(at(3 * DAY));
    expect(await queued(key)).toEqual([base + 3 * DAY]);
    expect(await schedule(at(DAY))).toBe(first);
    expect(await queued(key)).toEqual([base + DAY]);
    expect(await schedule(at(2 * DAY))).toBe(first);
    expect(await queued(key)).toEqual([base + DAY]);
  });

  it('rolls back with the caller transaction', async () => {
    const key = nextKey();
    const later = new Date(Date.now() + DAY);
    await inTx((tx) =>
      jobQueue.send(
        tx,
        QUEUE_NAMES.runAdvance,
        { runId: key },
        { singletonKey: key, startAfter: later },
      ),
    );
    await expect(
      inTx(async (tx) => {
        await jobQueue.schedule(tx, QUEUE_NAMES.runAdvance, { runId: key }, { singletonKey: key });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await queued(key)).toEqual([later.getTime()]);
  });
});

describe('jobQueue.cancelQueued (D-114)', () => {
  it("deletes the key's queued jobs and leaves other keys alone", async () => {
    const key = nextKey();
    const other = nextKey();
    const later = new Date(Date.now() + DAY);
    await inTx(async (tx) => {
      await jobQueue.send(
        tx,
        QUEUE_NAMES.runAdvance,
        { runId: key },
        { singletonKey: key, startAfter: later },
      );
      await jobQueue.send(
        tx,
        QUEUE_NAMES.runAdvance,
        { runId: other },
        { singletonKey: other, startAfter: later },
      );
    });
    expect(await inTx((tx) => jobQueue.cancelQueued(tx, QUEUE_NAMES.runAdvance, key))).toBe(1);
    expect(await queued(key)).toEqual([]);
    expect(await queued(other)).toEqual([later.getTime()]);
    expect(await inTx((tx) => jobQueue.cancelQueued(tx, QUEUE_NAMES.runAdvance, key))).toBe(0);
  });
});

describe('clearQueue (ADR 0006)', () => {
  it('deletes the queued and the started jobs of one queue only', async () => {
    const key = nextKey();
    const later = new Date(Date.now() + DAY);
    await inTx(async (tx) => {
      await jobQueue.send(tx, QUEUE_NAMES.notificationEmail, { n: 1 }, { startAfter: later });
      await jobQueue.send(tx, QUEUE_NAMES.notificationEmail, { n: 2 });
      await jobQueue.send(
        tx,
        QUEUE_NAMES.runAdvance,
        { runId: key },
        { singletonKey: key, startAfter: later },
      );
    });
    const db = await appDatabase();
    await db.execute(
      sql`update pgboss.job set state = 'active', started_on = now()
          where name = ${QUEUE_NAMES.notificationEmail} and data->>'n' = '2'`,
    );
    await clearQueue(QUEUE_NAMES.notificationEmail);
    const left = await db.execute(
      sql`select 1 from pgboss.job where name = ${QUEUE_NAMES.notificationEmail}`,
    );
    expect(left.rows).toEqual([]);
    expect(await queued(key)).toEqual([later.getTime()]);
  });
});
