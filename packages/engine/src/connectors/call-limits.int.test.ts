// Call limits of connector tools in the gateway's token buckets (D-227), against the real
// migrations and roles: concurrent calls never exceed a cap, a spent day limit gives the minute
// token back, buckets refill on the injected clock, and limits are per workspace and per tool.

import {
  closeDatabase,
  configureDatabase,
  newId,
  type OrgId,
  organisations,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresCallLimiter } from './call-limits';

const { rateBuckets, workspaces } = schema;
const actor = { kind: 'system', id: 'test', label: 'Call limits test' } as const;
const orgId = newId('org') as OrgId;
const wsA = newId('ws') as WorkspaceId;
const wsB = newId('ws') as WorkspaceId;
const ctx: TenantCtx = { orgId, workspaceIds: [wsA, wsB], actor };
const limiter = postgresCallLimiter();
const at = (iso: string) => new Date(iso);

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  await withTenant(ctx, async (tx) => {
    await tx.insert(organisations).values({ id: orgId, name: 'Limits', slug: `limits-${orgId}` });
    await tx.insert(workspaces).values([
      { id: wsA, orgId, name: 'Workspace A' },
      { id: wsB, orgId, name: 'Workspace B' },
    ]);
  });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const tokensOf = async (workspaceId: WorkspaceId, key: string) => {
  const [row] = await withTenant(ctx, (tx) =>
    tx
      .select({ tokens: rateBuckets.tokens })
      .from(rateBuckets)
      .where(and(eq(rateBuckets.workspaceId, workspaceId), eq(rateBuckets.key, key))),
  );
  return row ? Number(row.tokens) : undefined;
};

describe('postgres call limiter (D-227)', () => {
  it('grants exactly the per-minute cap to concurrent calls, then refills over the minute', async () => {
    const contractId = newId('ctr');
    const now = at('2026-12-08T10:00:00.000Z');
    const verdicts = await Promise.all(
      Array.from({ length: 8 }, () =>
        limiter.take({ orgId, workspaceId: wsA }, contractId, { perMinute: 5 }, now),
      ),
    );
    expect(verdicts.filter((v) => v.ok)).toHaveLength(5);
    const refused = verdicts.find((v) => !v.ok);
    expect(refused).toMatchObject({ ok: false, window: 'minute' });
    // One token comes back every 12 seconds.
    expect(refused && !refused.ok ? refused.retryAfterSeconds : 0).toBe(12);
    const later = at('2026-12-08T10:00:13.000Z');
    expect(
      await limiter.take({ orgId, workspaceId: wsA }, contractId, { perMinute: 5 }, later),
    ).toEqual({ ok: true });
    expect(
      await limiter.take({ orgId, workspaceId: wsA }, contractId, { perMinute: 5 }, later),
    ).toMatchObject({ ok: false });
  });

  it('gives the minute token back when the day limit is spent', async () => {
    const contractId = newId('ctr');
    const limits = { perMinute: 10, perDay: 2 };
    const now = at('2026-12-08T11:00:00.000Z');
    const tenant = { orgId, workspaceId: wsA };
    expect(await limiter.take(tenant, contractId, limits, now)).toEqual({ ok: true });
    expect(await limiter.take(tenant, contractId, limits, now)).toEqual({ ok: true });
    const refused = await limiter.take(tenant, contractId, limits, now);
    expect(refused).toMatchObject({ ok: false, window: 'day' });
    // Two calls were made: the refused one took nothing from the minute bucket.
    expect(await tokensOf(wsA, `mcp_minute:${contractId}`)).toBe(8);
    expect(await tokensOf(wsA, `mcp_day:${contractId}`)).toBe(0);
    // Over 12 hours later one call is back (2 a day refill one every 12 hours).
    expect(await limiter.take(tenant, contractId, limits, at('2026-12-08T23:30:00.000Z'))).toEqual({
      ok: true,
    });
  });

  it('keeps limits per workspace and per tool', async () => {
    const one = newId('ctr');
    const two = newId('ctr');
    const now = at('2026-12-08T12:00:00.000Z');
    const take = (workspaceId: WorkspaceId, contractId: string) =>
      limiter.take({ orgId, workspaceId }, contractId, { perMinute: 1 }, now);
    expect(await take(wsA, one)).toEqual({ ok: true });
    expect(await take(wsA, one)).toMatchObject({ ok: false });
    expect(await take(wsA, two)).toEqual({ ok: true });
    expect(await take(wsB, one)).toEqual({ ok: true });
  });

  it('takes nothing when the tool has no limits', async () => {
    const contractId = newId('ctr');
    expect(
      await limiter.take({ orgId, workspaceId: wsA }, contractId, {}, at('2026-12-08T13:00:00Z')),
    ).toEqual({ ok: true });
    expect(await tokensOf(wsA, `mcp_minute:${contractId}`)).toBeUndefined();
  });
});
