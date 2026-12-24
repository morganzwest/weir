// scim_tokens, scim_identities, scim_groups and scim_group_members (FR-13, SEC-01, ADR 0003,
// T7.4): tenant isolation, the hash-free column grants on tokens, uniqueness per organisation and
// the pre-authentication lookup function. Runs against the real image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type MemberId, newId, type OrgId, type UserId } from './ids';
import { runMigrations } from './migrate';
import {
  members,
  organisations,
  scimGroupMembers,
  scimGroups,
  scimIdentities,
  scimTokens,
  users,
} from './schema';
import { findScimTokenByPrefix } from './scim-lookup';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'SCIM table test' };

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

const UNIQUE_VIOLATION = '23505';
const RLS_VIOLATION = '42501';
const CHECK_VIOLATION = '23514';
const HASH = 'a'.repeat(64);

interface Org {
  orgId: OrgId;
  ctx: TenantCtx;
  memberId: MemberId;
  prefix: string;
}

async function seedOrg(tag: string): Promise<Org> {
  const orgId = newId('org');
  const ctx: TenantCtx = { orgId, workspaceIds: [], actor };
  const memberId = newId('mem');
  const userId: UserId = newId('usr');
  const prefix = `scim_${tag.padEnd(7, 'x')}`;
  await withTenant(ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: orgId, name: 'Org', slug: `o-${orgId.slice(-10)}` });
    await tx.insert(users).values({ id: userId, name: 'P', email: `${tag}@scim.test` });
    await tx.insert(members).values({ id: memberId, orgId, userId, role: 'viewer' });
    await tx.insert(scimTokens).values({ id: newId('sct'), orgId, prefix, secretHash: HASH });
    await tx.insert(scimIdentities).values({ memberId, orgId, userName: `${tag}@scim.test` });
    const groupId = newId('grp');
    await tx.insert(scimGroups).values({ id: groupId, orgId, displayName: 'Engineering' });
    await tx.insert(scimGroupMembers).values({ groupId, memberId, orgId });
  });
  return { orgId, ctx, memberId, prefix };
}

describe('scim tables', () => {
  let pg: TestPostgres;
  let a: Org;
  let b: Org;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    a = await seedOrg('aaaa');
    b = await seedOrg('bbbb');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('keeps every SCIM table to its own organisation', async () => {
    const seenByB = await withTenant(b.ctx, async (tx) => ({
      tokens: await tx.select({ orgId: scimTokens.orgId }).from(scimTokens),
      identities: await tx.select().from(scimIdentities),
      groups: await tx.select().from(scimGroups),
      groupMembers: await tx.select().from(scimGroupMembers),
    }));
    expect(seenByB.tokens.map((t) => t.orgId)).toEqual([b.orgId]);
    expect(seenByB.identities.map((t) => t.orgId)).toEqual([b.orgId]);
    expect(seenByB.groups.map((t) => t.orgId)).toEqual([b.orgId]);
    expect(seenByB.groupMembers.map((t) => t.orgId)).toEqual([b.orgId]);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(scimGroups).values({ id: newId('grp'), orgId: a.orgId, displayName: 'X' }),
        ),
      ),
    ).toBe(RLS_VIOLATION);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx
            .insert(scimTokens)
            .values({ id: newId('sct'), orgId: a.orgId, prefix: 'scim_zzzzzzz', secretHash: HASH }),
        ),
      ),
    ).toBe(RLS_VIOLATION);
    const updated = await withTenant(b.ctx, (tx) =>
      tx.update(scimGroups).set({ role: 'admin' }).where(eq(scimGroups.orgId, a.orgId)).returning(),
    );
    expect(updated).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(scimIdentities).where(eq(scimIdentities.memberId, a.memberId)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('never lets the application read a token hash or change a token prefix', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.select({ h: scimTokens.secretHash }).from(scimTokens)),
      ),
    ).toBe(RLS_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.update(scimTokens).set({ prefix: 'scim_yyyyyyy' })),
      ),
    ).toBe(RLS_VIOLATION);
  });

  it('finds a token by prefix across tenants only through the lookup function', async () => {
    const found = await findScimTokenByPrefix(a.prefix);
    expect(found).toMatchObject({ orgId: a.orgId, secretHash: HASH, status: 'active' });
    expect(await findScimTokenByPrefix('scim_nothere')).toBeNull();
    expect(await findScimTokenByPrefix("scim_'; --")).toBeNull();
  });

  it('keeps group names and user names unique per organisation, and roles below Owner', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(scimGroups)
            .values({ id: newId('grp'), orgId: a.orgId, displayName: 'engineering' }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(scimGroups)
            .values({ id: newId('grp'), orgId: a.orgId, displayName: 'Owners', role: 'owner' }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // Another organisation may use the same names.
    await withTenant(b.ctx, (tx) =>
      tx.insert(scimGroups).values({ id: newId('grp'), orgId: b.orgId, displayName: 'Sales' }),
    );
    await withTenant(a.ctx, (tx) =>
      tx.insert(scimGroups).values({ id: newId('grp'), orgId: a.orgId, displayName: 'Sales' }),
    );
  });

  it('removes SCIM rows with the membership', async () => {
    await withTenant(a.ctx, (tx) => tx.delete(members).where(eq(members.id, a.memberId)));
    const left = await withTenant(a.ctx, async (tx) => ({
      identities: await tx.select().from(scimIdentities),
      groupMembers: await tx.select().from(scimGroupMembers),
    }));
    expect(left).toEqual({ identities: [], groupMembers: [] });
  });
});
