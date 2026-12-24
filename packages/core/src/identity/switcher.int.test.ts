// What the organisation and workspace switcher lists (T1.3, FR-03, SEC-01, D-02 "memberships
// only"), against the real migrations and RLS policies.

import {
  closeDatabase,
  configureDatabase,
  members,
  newId,
  runMigrations,
  type TenantCtx,
  withTenant,
  workspaces,
} from '@weir/db';
import { signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from './sign-up';
import { listMemberOrganisations, listOrganisationWorkspaces } from './switcher';

const deps = { hashPassword: async (password: string) => `test-hash:${password.length}` };
const system = { kind: 'system', id: 'test', label: 'Switcher test' };

let counter = 0;
async function newOwner(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `switcher${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    deps,
  );
  if (result.kind !== 'created') throw new Error('expected a new organisation');
  return result;
}

const userOf = (created: SignUpCreated) => ({ id: created.userId, name: 'Morgan West' });

const systemTenant = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [],
  actor: system,
});

/** The tenant a console request for the owner's primary workspace would use. */
const requestTenant = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [created.workspaceId],
  userId: created.userId,
  actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
});

async function join(org: SignUpCreated, user: SignUpCreated, status = 'active') {
  const id = newId('mem');
  await withTenant(systemTenant(org), (tx) =>
    tx
      .insert(members)
      .values({ id, orgId: org.orgId, userId: user.userId, role: 'viewer', status }),
  );
  return id;
}

async function addWorkspace(org: SignUpCreated, name: string) {
  const id = newId('ws');
  await withTenant(systemTenant(org), (tx) =>
    tx.insert(workspaces).values({ id, orgId: org.orgId, name }),
  );
  return id;
}

describe('switcher listings (T1.3)', () => {
  let pg: TestPostgres;
  let zeta: SignUpCreated;
  let alpha: SignUpCreated;
  let mid: SignUpCreated;
  let outsider: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    zeta = await newOwner('Zeta Lodges');
    alpha = await newOwner('alpha Hotels');
    mid = await newOwner('Midway Suites');
    outsider = await newOwner('Outsider Group');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('listMemberOrganisations', () => {
    it("lists only the user's own organisation for a new owner", async () => {
      expect(await listMemberOrganisations(userOf(zeta))).toEqual([
        { id: zeta.orgId, slug: zeta.slug, name: 'Zeta Lodges', plan: 'trial' },
      ]);
    });

    it('lists every active membership sorted by name, ignoring case', async () => {
      await join(alpha, zeta);
      await join(mid, zeta);
      const names = (await listMemberOrganisations(userOf(zeta))).map((org) => org.name);
      expect(names).toEqual(['alpha Hotels', 'Midway Suites', 'Zeta Lodges']);
    });

    it('leaves out invited and suspended memberships', async () => {
      const invited = await newOwner('Invited Org');
      const suspended = await newOwner('Suspended Org');
      await join(invited, outsider, 'invited');
      const memberId = await join(suspended, outsider);
      await withTenant(systemTenant(suspended), (tx) =>
        tx.update(members).set({ status: 'suspended' }).where(eq(members.id, memberId)),
      );
      expect((await listMemberOrganisations(userOf(outsider))).map((org) => org.name)).toEqual([
        'Outsider Group',
      ]);
    });

    it('never lists organisations the user is not a member of', async () => {
      const slugs = (await listMemberOrganisations(userOf(outsider))).map((org) => org.slug);
      expect(slugs).not.toContain(zeta.slug);
      expect(slugs).not.toContain(alpha.slug);
    });

    it('returns nothing for a malformed or unknown user', async () => {
      expect(await listMemberOrganisations({ id: 'usr_nope', name: 'X' })).toEqual([]);
      expect(await listMemberOrganisations({ id: newId('usr'), name: 'X' })).toEqual([]);
    });
  });

  describe('listOrganisationWorkspaces', () => {
    it("lists the organisation's workspaces, oldest first", async () => {
      const staging = await addWorkspace(alpha, 'Staging');
      const brand = await addWorkspace(alpha, 'Another brand');
      expect(await listOrganisationWorkspaces(requestTenant(alpha))).toEqual([
        { id: alpha.workspaceId, name: 'Production' },
        { id: staging, name: 'Staging' },
        { id: brand, name: 'Another brand' },
      ]);
    });

    it("never lists another organisation's workspaces (SEC-01)", async () => {
      const ids = (await listOrganisationWorkspaces(requestTenant(outsider))).map((ws) => ws.id);
      expect(ids).toEqual([outsider.workspaceId]);
      expect(ids).not.toContain(alpha.workspaceId);
    });
  });
});
