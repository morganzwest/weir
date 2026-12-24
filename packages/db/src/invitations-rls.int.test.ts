// invitations (FR-14, D-163): tenant isolation, the token hash constraints and the
// pre-authentication lookup by link secret. Runs against the real infra/postgres image, roles and
// migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type UserId } from './ids';
import { findInvitationByTokenHash } from './invitation-lookup';
import { runMigrations } from './migrate';
import { invitations, organisations, users } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Invitation table test' };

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

const hash = (c: string) => c.repeat(64);

describe('invitations', () => {
  let pg: TestPostgres;
  const inviter: UserId = newId('usr');
  const orgs = [newId('org'), newId('org')] as const;
  const ctx = (orgId: OrgId): TenantCtx => ({ orgId, workspaceIds: [], actor });
  const ids = [newId('inv'), newId('inv')] as const;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await withTenant(ctx(orgs[0]), (tx) =>
      tx.insert(users).values({ id: inviter, name: 'Owner', email: `${inviter}@x.test` }),
    );
    for (const [i, orgId] of orgs.entries()) {
      await withTenant(ctx(orgId), async (tx) => {
        await tx
          .insert(organisations)
          .values({ id: orgId, name: 'Org', slug: `o-${orgId.slice(-10)}` });
        await tx.insert(invitations).values({
          id: ids[i] as (typeof ids)[number],
          orgId,
          email: 'person@x.test',
          role: 'builder',
          inviterId: inviter,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          tokenHash: hash(i === 0 ? 'a' : 'b'),
          sentAt: new Date().toISOString(),
        });
      });
    }
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('keeps each organisation to its own invitations', async () => {
    const seen = await withTenant(ctx(orgs[1]), (tx) => tx.select().from(invitations));
    expect(seen.map((row) => row.id)).toEqual([ids[1]]);
    const updated = await withTenant(ctx(orgs[1]), (tx) =>
      tx
        .update(invitations)
        .set({ status: 'canceled' })
        .where(eq(invitations.id, ids[0]))
        .returning(),
    );
    expect(updated).toEqual([]);
  });

  it('refuses a malformed or duplicate token hash', async () => {
    expect(
      await failure(
        withTenant(ctx(orgs[0]), (tx) =>
          tx.update(invitations).set({ tokenHash: 'nope' }).where(eq(invitations.id, ids[0])),
        ),
      ),
    ).toBe('23514');
    expect(
      await failure(
        withTenant(ctx(orgs[0]), (tx) =>
          tx
            .update(invitations)
            .set({ tokenHash: hash('b') })
            .where(eq(invitations.id, ids[0])),
        ),
      ),
    ).toBe('23505');
  });

  it('finds an invitation by exact hash only, from any tenant, without leaking the setting', async () => {
    expect(await findInvitationByTokenHash(hash('b'))).toEqual({ id: ids[1], orgId: orgs[1] });
    expect(await findInvitationByTokenHash(hash('c'))).toBeNull();
    expect(await findInvitationByTokenHash("' or 1=1 --")).toBeNull();
    const setting = await withTenant(ctx(orgs[0]), async (tx) => {
      await tx.execute(sql`select * from invitation_lookup(${hash('a')})`);
      const rows = await tx.execute<{ v: string | null }>(
        sql`select current_setting('app.invitation_token_hash', true) as v`,
      );
      return rows.rows[0]?.v ?? '';
    });
    expect(setting).toBe('');
  });

  it('does not let the application role use the lookup policy itself', async () => {
    const rows = await withTenant(ctx(orgs[0]), async (tx) => {
      await tx.execute(sql`select set_config('app.invitation_token_hash', ${hash('b')}, true)`);
      return tx.select({ id: invitations.id }).from(invitations);
    });
    expect(rows.map((row) => row.id)).toEqual([ids[0]]);
  });
});
