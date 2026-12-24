// FR-01 sign-up transaction against the real migrations and roles (BUILD_PLAN T1.1).

import {
  closeDatabase,
  configureDatabase,
  members,
  newId,
  organisations,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
  withUser,
  workspaces,
} from '@weir/db';
import { verify } from '@weir/ledger';
import { type SignUp, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from './sign-up';

const hashPassword = async (password: string) => `test-hash:${password.length}`;
const deps = { hashPassword };

let counter = 0;
function input(overrides: Partial<Record<keyof SignUp, unknown>> = {}): SignUp {
  counter += 1;
  return signUpSchema.parse({
    name: 'Morgan West',
    email: `owner${counter}@nqg.example`,
    password: 'correct horse battery staple',
    organisationName: 'Northquay Group',
    terms: true,
    ...overrides,
  });
}

const system = { kind: 'system', id: 'test', label: 'Sign-up test' };

function tenantOf(created: SignUpCreated): TenantCtx {
  return {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: system,
  };
}

/** Users and credentials have no RLS, so any transaction can count them. */
async function identityRows(email: string) {
  return withTenant({ orgId: newId('org'), workspaceIds: [], actor: system }, async (tx) => {
    const users = await tx.select().from(schema.users).where(eq(schema.users.email, email));
    const accounts = users[0]
      ? await tx.select().from(schema.accounts).where(eq(schema.accounts.userId, users[0].id))
      : [];
    return { users, accounts };
  });
}

describe('signUpOwner (FR-01)', () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('creates the user, organisation, Production workspace and Owner membership together', async () => {
    const data = input();
    const result = await signUpOwner(data, deps);
    if (result.kind !== 'created') throw new Error('expected a new organisation');

    const identity = await identityRows(data.email);
    expect(identity.users).toMatchObject([
      { id: result.userId, name: 'Morgan West', email: data.email, emailVerified: false },
    ]);
    expect(identity.accounts).toMatchObject([
      { providerId: 'credential', accountId: result.userId, password: 'test-hash:28' },
    ]);

    const tenant = await withTenant(tenantOf(result), async (tx) => ({
      orgs: await tx.select().from(organisations),
      workspaces: await tx.select().from(workspaces),
      members: await tx.select().from(members),
      policies: await tx.select().from(schema.policies),
    }));
    expect(tenant.policies).toMatchObject([
      { workspaceId: result.workspaceId, maxHops: 8, rateLimit: 600, loopDetect: true },
    ]);
    expect(tenant.orgs).toMatchObject([
      {
        id: result.orgId,
        name: 'Northquay Group',
        slug: result.slug,
        region: 'uk',
        plan: 'trial',
        timeZone: 'Europe/London',
        requireMfa: true,
        ssoEnforced: false,
        primaryWorkspaceId: result.workspaceId,
      },
    ]);
    expect(tenant.workspaces).toMatchObject([
      { id: result.workspaceId, name: 'Production', description: 'Your first workspace' },
    ]);
    expect(tenant.members).toMatchObject([
      { id: result.memberId, userId: result.userId, role: 'owner', status: 'active' },
    ]);
  });

  it('writes workspace.created as the first entry of a valid ledger chain (D-09)', async () => {
    const result = await signUpOwner(input(), deps);
    if (result.kind !== 'created') throw new Error('expected a new organisation');
    const ctx = tenantOf(result);
    const entries = await withTenant(ctx, (tx) =>
      tx
        .select()
        .from(schema.ledgerEntries)
        .where(eq(schema.ledgerEntries.workspaceId, result.workspaceId)),
    );
    expect(entries).toMatchObject([
      {
        seq: 1,
        type: 'workspace.created',
        actor: { kind: 'user', id: result.userId, label: 'Morgan West' },
        subject: { kind: 'workspace', id: result.workspaceId },
        payload: { name: 'Production', orgId: result.orgId, primary: true, via: 'sign_up' },
      },
    ]);
    const check = await verify(ctx, result.workspaceId, { record: false });
    expect(check).toMatchObject({ ok: true, count: 1, failures: 0 });
  });

  it('commits nothing when any step fails', async () => {
    const data = input({ organisationName: 'Doomed Ltd' });
    let seen: SignUpCreated | undefined;
    await expect(
      signUpOwner(data, {
        hashPassword,
        afterProvision: async (_tx, created) => {
          seen = { ...created };
          throw new Error('provisioning failed');
        },
      }),
    ).rejects.toThrow('provisioning failed');
    if (!seen) throw new Error('afterProvision did not run');

    expect(await identityRows(data.email)).toEqual({ users: [], accounts: [] });
    const tenant = await withTenant(tenantOf(seen), async (tx) => ({
      orgs: await tx.select().from(organisations),
      workspaces: await tx.select().from(workspaces),
      members: await tx.select().from(members),
      policies: await tx.select().from(schema.policies),
      ledger: await tx.select().from(schema.ledgerEntries),
    }));
    expect(tenant).toEqual({ orgs: [], workspaces: [], members: [], policies: [], ledger: [] });
    // The slug is free again.
    const retry = await signUpOwner(input({ organisationName: 'Doomed Ltd' }), deps);
    expect(retry).toMatchObject({ kind: 'created', slug: 'doomed-ltd' });
  });

  it('reports an existing email without writing anything', async () => {
    const first = input({ organisationName: 'Original Org' });
    await signUpOwner(first, deps);
    const again = await signUpOwner(
      input({ email: first.email.toUpperCase(), organisationName: 'Second Org' }),
      deps,
    );
    expect(again).toMatchObject({ kind: 'existing' });
    expect((await identityRows(first.email)).users).toHaveLength(1);
    const second = await signUpOwner(input({ organisationName: 'Second Org' }), deps);
    // "Second Org" was never created by the duplicate attempt, so its slug is unused.
    expect(second).toMatchObject({ kind: 'created', slug: 'second-org' });
  });

  it('derives unique slugs and skips reserved ones (D-02)', async () => {
    const results = [];
    for (const name of ['Bravo & Co', 'Bravo Co', 'BRAVO-CO', 'Admin']) {
      results.push(await signUpOwner(input({ organisationName: name }), deps));
    }
    expect(results.map((r) => (r.kind === 'created' ? r.slug : r.kind))).toEqual([
      'bravo-co',
      'bravo-co-2',
      'bravo-co-3',
      'admin-2',
    ]);
  });

  it('gives concurrent sign-ups distinct slugs and lets only one claim an email', async () => {
    const sameName = await Promise.all(
      Array.from({ length: 6 }, () => signUpOwner(input({ organisationName: 'Charlie' }), deps)),
    );
    const slugs = sameName.map((r) => (r.kind === 'created' ? r.slug : 'none')).sort();
    expect(new Set(slugs).size).toBe(6);
    expect(slugs).toContain('charlie');

    const email = input().email;
    const sameEmail = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        signUpOwner(input({ email, organisationName: `Delta ${i}` }), deps),
      ),
    );
    expect(sameEmail.filter((r) => r.kind === 'created')).toHaveLength(1);
    expect(sameEmail.filter((r) => r.kind === 'existing')).toHaveLength(3);
  });

  it('lets the new owner find their organisation through user-scoped reads (FR-03)', async () => {
    const result = await signUpOwner(input({ organisationName: 'Echo' }), deps);
    if (result.kind !== 'created') throw new Error('expected a new organisation');
    const orgs = await withUser({ userId: result.userId, actor: system }, (tx) =>
      tx
        .select({ id: organisations.id, slug: organisations.slug })
        .from(organisations)
        .innerJoin(members, eq(members.orgId, organisations.id)),
    );
    expect(orgs).toEqual([{ id: result.orgId, slug: 'echo' }]);
  });
});
