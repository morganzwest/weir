// The "Require two-factor" policy against the real migrations and roles (T7.2, FR-10, FR-11,
// D-36, D-37, D-160): sign-up's default, the admin view of members' second factors, the
// setting with its ledger entry, the role check, and organisation isolation.

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { Forbidden, signUpSchema, ValidationFailed } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from './sign-up';
import {
  getTwoFactorPolicy,
  organisationsRequiringTwoFactor,
  setRequireTwoFactor,
} from './two-factor';

const hashPassword = async (password: string) => `test-hash:${password.length}`;
let counter = 0;

async function newOrg(name: string, requireMfa?: boolean): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name,
      email: `owner${counter}-${Date.now()}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName: `Org ${counter}`,
      terms: true,
    }),
    requireMfa === undefined ? { hashPassword } : { hashPassword, requireMfa },
  );
  if (result.kind !== 'created') throw new Error('expected a new organisation');
  return result;
}

const tenantOf = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [created.workspaceId],
  userId: created.userId,
  actor: { kind: 'user', id: created.userId, label: 'Owner' },
});

/** Identity rows have no RLS: any tenant transaction may write them in a test. */
async function identity(write: Parameters<typeof withTenant>[1]) {
  return withTenant(
    { orgId: newId('org'), workspaceIds: [], actor: { kind: 'system', id: 't', label: 't' } },
    write,
  );
}

async function addMember(org: SignUpCreated, name: string, role: string) {
  const userId = newId('usr');
  await identity(async (tx) => {
    await tx.insert(schema.users).values({
      id: userId,
      name,
      email: `${userId}@nqg.example`,
      emailVerified: true,
    });
  });
  await withTenant(tenantOf(org), async (tx) => {
    await tx
      .insert(schema.members)
      .values({ id: newId('mem'), orgId: org.orgId, userId, role, status: 'active' });
  });
  return userId;
}

describe('two-factor policy (T7.2)', () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('new organisations require two-factor unless sign-up says otherwise', async () => {
    const on = await newOrg('Ada Owner');
    const off = await newOrg('Bo Owner', false);
    expect((await getTwoFactorPolicy(tenantOf(on))).requireMfa).toBe(true);
    expect((await getTwoFactorPolicy(tenantOf(off))).requireMfa).toBe(false);
    expect(
      await organisationsRequiringTwoFactor({ id: on.userId, name: 'Ada Owner' }),
    ).toHaveLength(1);
    expect(await organisationsRequiringTwoFactor({ id: off.userId, name: 'Bo Owner' })).toEqual([]);
  });

  it('lists each member’s second factors and who is non-compliant, for this organisation only', async () => {
    const org = await newOrg('Cy Owner');
    const other = await newOrg('Di Owner');
    const withTotp = await addMember(org, 'Eve Totp', 'builder');
    const withPasskey = await addMember(org, 'Fay Passkey', 'viewer');
    await addMember(other, 'Gus Elsewhere', 'viewer');
    await identity(async (tx) => {
      await tx
        .update(schema.users)
        .set({ twoFactorEnabled: true })
        .where(eq(schema.users.id, withTotp));
      await tx.insert(schema.passkeys).values({
        id: `pk-${withPasskey}`,
        userId: withPasskey,
        publicKey: 'cHVibGljLWtleQ',
        credentialID: `cred-${withPasskey}`,
        counter: 0,
        deviceType: 'multiDevice',
        backedUp: true,
      });
    });
    const view = await getTwoFactorPolicy(tenantOf(org));
    expect(view.members.map((m) => [m.name, m.twoFactor])).toEqual([
      ['Cy Owner', 'off'],
      ['Eve Totp', 'authenticator'],
      ['Fay Passkey', 'passkey'],
    ]);
    expect(view.nonCompliant.map((m) => m.name)).toEqual(['Cy Owner']);
  });

  it('turns the requirement off and on with one org.updated entry per change', async () => {
    const org = await newOrg('Hal Owner');
    const owner = { tenant: tenantOf(org), role: 'owner' };
    expect(await setRequireTwoFactor(owner, { requireMfa: false })).toEqual({
      requireMfa: false,
      changed: true,
    });
    expect(await setRequireTwoFactor(owner, { requireMfa: false })).toEqual({
      requireMfa: false,
      changed: false,
    });
    await setRequireTwoFactor(owner, { requireMfa: true });
    const entries = await withTenant(tenantOf(org), (tx) =>
      tx
        .select({
          type: schema.ledgerEntries.type,
          summary: schema.ledgerEntries.summary,
          payload: schema.ledgerEntries.payload,
        })
        .from(schema.ledgerEntries)
        .where(
          and(
            eq(schema.ledgerEntries.workspaceId, org.workspaceId),
            eq(schema.ledgerEntries.type, 'org.updated'),
          ),
        )
        .orderBy(schema.ledgerEntries.seq),
    );
    expect(entries).toEqual([
      {
        type: 'org.updated',
        summary: 'Two-factor no longer required',
        payload: { before: { requireMfa: true }, after: { requireMfa: false } },
      },
      {
        type: 'org.updated',
        summary: 'Two-factor required for all members',
        payload: { before: { requireMfa: false }, after: { requireMfa: true } },
      },
    ]);
  });

  it('refuses roles without members:manage and malformed input', async () => {
    const org = await newOrg('Ivy Owner');
    await expect(
      setRequireTwoFactor({ tenant: tenantOf(org), role: 'builder' }, { requireMfa: false }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      setRequireTwoFactor({ tenant: tenantOf(org), role: 'admin' }, { requireMfa: 'no' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    expect((await getTwoFactorPolicy(tenantOf(org))).requireMfa).toBe(true);
  });
});
