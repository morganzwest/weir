// subject_keys (T6.2, SPEC FR-95, SEC-01, D-148): tenant isolation, grants, the digest function and
// the triggers that index event data and approval context. Runs against the real infra/postgres
// image, roles and migrations.

import { createHash } from 'node:crypto';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { events, organisations, policies, subjectKeys, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Subject keys test' };
const NOW = '2026-12-05T10:00:00.000Z';

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('Expected the statement to fail.');
}

const INSUFFICIENT_PRIVILEGE = '42501';

interface Tenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  return { orgId, workspaceId, ctx: { orgId, workspaceIds: [workspaceId], actor } };
}

const digest = (orgId: string, value: string) =>
  createHash('sha256').update(`${orgId}:${value}`).digest('hex');

async function seed(tenant: Tenant, name: string, data: Record<string, unknown>): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    await tx.insert(workspaces).values({ id: tenant.workspaceId, orgId: tenant.orgId, name });
    await tx
      .insert(policies)
      .values({ id: newId('pol'), orgId: tenant.orgId, workspaceId: tenant.workspaceId });
    await tx.insert(events).values({
      id: newId('evt'),
      orgId: tenant.orgId,
      workspaceId: tenant.workspaceId,
      ts: NOW,
      name: 'guest.message.received',
      data,
      source: { kind: 'api', label: 'Test' },
      correlationId: newId('cor'),
      hop: 0,
      status: 'accepted',
      checks: [],
    });
  });
}

describe('subject_keys table (FR-95)', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme', {
      guestName: '  Amelia Hart ',
      phone: '+44 7700 900123',
      reservationId: 'AA-24811',
      unit: 'Flat 4',
      ab: 'x',
    });
    await seed(b, 'bravo', { guestName: 'Amelia Hart' });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const keys = (ctx: TenantCtx) =>
    withTenant(ctx, (tx) =>
      tx.select({ ws: subjectKeys.workspaceId, digest: subjectKeys.keyDigest }).from(subjectKeys),
    );

  it('indexes the PII fields and reservationId of new events as keyed digests', async () => {
    const rows = await keys(a.ctx);
    expect(rows.map((r) => r.digest).sort()).toEqual(
      [
        digest(a.orgId, 'amelia hart'),
        digest(a.orgId, '+44 7700 900123'),
        digest(a.orgId, '447700900123'),
        digest(a.orgId, 'aa-24811'),
      ].sort(),
    );
    const found = await withTenant(a.ctx, (tx) =>
      tx.execute<{ d: string[] }>(
        sql`SELECT subject_key_digests(${a.orgId}, '+447700900123') AS d`,
      ),
    );
    expect(found.rows[0]?.d).toContain(digest(a.orgId, '447700900123'));
  });

  it('shows a tenant only its own rows and refuses rows for another tenant', async () => {
    expect(await keys(b.ctx)).toEqual([
      { ws: b.workspaceId, digest: digest(b.orgId, 'amelia hart') },
    ]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(subjectKeys).values({
            orgId: b.orgId,
            workspaceId: b.workspaceId,
            keyDigest: digest(b.orgId, 'x'.repeat(3)),
            sourceKind: 'event',
            sourceId: newId('evt'),
            correlationId: newId('cor'),
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('gives the application no UPDATE or DELETE', async () => {
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(subjectKeys)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.update(subjectKeys).set({ sourceKind: 'approval' })),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
