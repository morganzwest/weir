// beforeCommit() (T8.3, D-179): work deferred to the end of a withTenant() transaction runs inside
// it, in order, after the body; it rolls back with the transaction and fails it when it throws.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId } from './ids';
import { runMigrations } from './migrate';
import { organisations } from './schema';
import { beforeCommit, withTenant } from './tenant';

const ctx = {
  orgId: newId('org'),
  workspaceIds: [newId('ws')],
  actor: { kind: 'system', id: 'test', label: 'Before commit test' },
};

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const txid = (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) =>
  tx.execute<{ id: string }>(sql`select txid_current()::text as id`).then((r) => r.rows[0]?.id);

describe('beforeCommit', () => {
  it('runs the deferred work after the body, in order, in the same transaction', async () => {
    const order: string[] = [];
    let bodyTx: string | undefined;
    const deferredTx: (string | undefined)[] = [];
    const value = await withTenant(ctx, async (tx) => {
      bodyTx = await txid(tx);
      beforeCommit(tx, async () => {
        order.push('first');
        deferredTx.push(await txid(tx));
        // Work registered while flushing runs too, after the rest.
        beforeCommit(tx, async () => {
          order.push('nested');
        });
      });
      beforeCommit(tx, async () => {
        order.push('second');
        deferredTx.push(await txid(tx));
      });
      order.push('body');
      return 42;
    });
    expect(value).toBe(42);
    expect(order).toEqual(['body', 'first', 'second', 'nested']);
    expect(deferredTx).toEqual([bodyTx, bodyTx]);
  });

  it('fails and rolls back the transaction when deferred work throws', async () => {
    const orgId = newId('org');
    const tenant = { ...ctx, orgId };
    await expect(
      withTenant(tenant, async (tx) => {
        await tx.insert(organisations).values({ id: orgId, name: 'Rolled back', slug: orgId });
        beforeCommit(tx, async () => {
          throw new Error('deferred failure');
        });
      }),
    ).rejects.toThrow('deferred failure');
    const rows = await withTenant(tenant, (tx) =>
      tx.select().from(organisations).where(eq(organisations.id, orgId)),
    );
    expect(rows).toEqual([]);
  });

  it('skips deferred work when the body throws', async () => {
    let ran = false;
    await expect(
      withTenant(ctx, async (tx) => {
        beforeCommit(tx, async () => {
          ran = true;
        });
        throw new Error('body failure');
      }),
    ).rejects.toThrow('body failure');
    expect(ran).toBe(false);
  });
});
