// Which organisation and workspace a signed-in user may enter (T1.2, SEC-01, FR-03), against the
// real migrations and RLS policies.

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
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from './sign-up';
import { defaultWorkspace, resolveWorkspaceAccess } from './tenancy';

const deps = { hashPassword: async (password: string) => `test-hash:${password.length}` };
const system = { kind: 'system', id: 'test', label: 'Tenancy test' };

let counter = 0;
async function newOwner(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `tenancy${counter}@nqg.example`,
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

const tenantOf = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [],
  actor: system,
});

describe('tenancy resolution (T1.2)', () => {
  let pg: TestPostgres;
  let alpha: SignUpCreated;
  let beta: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    alpha = await newOwner('Alpha Hotels');
    beta = await newOwner('Beta Resorts');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('resolveWorkspaceAccess', () => {
    it('returns the organisation, workspace and role of a member', async () => {
      const access = await resolveWorkspaceAccess(userOf(alpha), alpha.slug, alpha.workspaceId);
      expect(access).toEqual({
        org: {
          id: alpha.orgId,
          slug: alpha.slug,
          name: 'Alpha Hotels',
          plan: 'trial',
          timeZone: 'Europe/London',
          requireMfa: true,
        },
        workspace: { id: alpha.workspaceId, name: 'Production' },
        member: { id: alpha.memberId, role: 'owner' },
        tenant: {
          orgId: alpha.orgId,
          workspaceIds: [alpha.workspaceId],
          userId: alpha.userId,
          actor: { kind: 'user', id: alpha.userId, label: 'Morgan West' },
        },
      });
    });

    it('refuses another organisation, whatever the workspace', async () => {
      expect(await resolveWorkspaceAccess(userOf(alpha), beta.slug, beta.workspaceId)).toBeNull();
      expect(await resolveWorkspaceAccess(userOf(alpha), beta.slug, alpha.workspaceId)).toBeNull();
    });

    it("refuses a foreign workspace under the user's own organisation", async () => {
      expect(await resolveWorkspaceAccess(userOf(alpha), alpha.slug, beta.workspaceId)).toBeNull();
    });

    it('refuses unknown and malformed organisations and workspaces', async () => {
      const cases: [string, string][] = [
        ['no-such-org', alpha.workspaceId],
        [alpha.slug, newId('ws')],
        [alpha.slug, 'production'],
        [alpha.slug, alpha.orgId],
        ['Alpha-Hotels', alpha.workspaceId],
        ["alpha' or '1'='1", alpha.workspaceId],
        [alpha.slug, `${alpha.workspaceId},${beta.workspaceId}`],
        ['', ''],
      ];
      for (const [slug, ws] of cases) {
        expect(await resolveWorkspaceAccess(userOf(alpha), slug, ws), `${slug} ${ws}`).toBeNull();
      }
    });

    it('refuses a malformed or unknown user', async () => {
      expect(
        await resolveWorkspaceAccess({ id: 'usr_nope', name: 'X' }, alpha.slug, alpha.workspaceId),
      ).toBe(null);
      expect(
        await resolveWorkspaceAccess(
          { id: newId('usr'), name: 'X' },
          alpha.slug,
          alpha.workspaceId,
        ),
      ).toBeNull();
    });

    it('lets a member of several organisations into each, with the role held there', async () => {
      const memberId = newId('mem');
      await withTenant(tenantOf(beta), (tx) =>
        tx.insert(members).values({
          id: memberId,
          orgId: beta.orgId,
          userId: alpha.userId,
          role: 'viewer',
          status: 'active',
        }),
      );
      const second = newId('ws');
      await withTenant(tenantOf(beta), (tx) =>
        tx.insert(workspaces).values({ id: second, orgId: beta.orgId, name: 'Staging' }),
      );

      expect(await resolveWorkspaceAccess(userOf(alpha), beta.slug, second)).toEqual({
        org: {
          id: beta.orgId,
          slug: beta.slug,
          name: 'Beta Resorts',
          plan: 'trial',
          timeZone: 'Europe/London',
          requireMfa: true,
        },
        workspace: { id: second, name: 'Staging' },
        member: { id: memberId, role: 'viewer' },
        tenant: expect.objectContaining({ orgId: beta.orgId, workspaceIds: [second] }),
      });
      // Still the owner in their own organisation.
      const own = await resolveWorkspaceAccess(userOf(alpha), alpha.slug, alpha.workspaceId);
      expect(own?.member.role).toBe('owner');

      // Suspended or merely invited members are refused.
      for (const status of ['suspended', 'invited'] as const) {
        await withTenant(tenantOf(beta), (tx) =>
          tx.update(members).set({ status }).where(eq(members.id, memberId)),
        );
        expect(await resolveWorkspaceAccess(userOf(alpha), beta.slug, second), status).toBeNull();
      }
      await withTenant(tenantOf(beta), (tx) =>
        tx.delete(members).where(and(eq(members.id, memberId), eq(members.orgId, beta.orgId))),
      );
      expect(await resolveWorkspaceAccess(userOf(alpha), beta.slug, second)).toBeNull();
    });
  });

  describe('defaultWorkspace', () => {
    it("returns the primary workspace of the user's first organisation", async () => {
      expect(await defaultWorkspace(userOf(alpha))).toEqual({
        orgSlug: alpha.slug,
        workspaceId: alpha.workspaceId,
      });
    });

    it('prefers the oldest active membership and skips suspended ones', async () => {
      const gamma = await newOwner('Gamma Inns');
      // gamma's owner also joins alpha later: their own (older) organisation stays the default.
      const memberId = newId('mem');
      await withTenant(tenantOf(alpha), (tx) =>
        tx.insert(members).values({
          id: memberId,
          orgId: alpha.orgId,
          userId: gamma.userId,
          role: 'builder',
          status: 'active',
        }),
      );
      expect(await defaultWorkspace(userOf(gamma))).toEqual({
        orgSlug: gamma.slug,
        workspaceId: gamma.workspaceId,
      });

      // Suspended in their own organisation: falls back to the next membership.
      await withTenant(tenantOf(gamma), (tx) =>
        tx.update(members).set({ status: 'suspended' }).where(eq(members.id, gamma.memberId)),
      );
      expect(await defaultWorkspace(userOf(gamma))).toEqual({
        orgSlug: alpha.slug,
        workspaceId: alpha.workspaceId,
      });
    });

    it('narrows to one organisation when a slug is given', async () => {
      expect(await defaultWorkspace(userOf(alpha), alpha.slug)).toEqual({
        orgSlug: alpha.slug,
        workspaceId: alpha.workspaceId,
      });
      expect(await defaultWorkspace(userOf(alpha), beta.slug)).toBeNull();
      expect(await defaultWorkspace(userOf(alpha), 'NOT A SLUG')).toBeNull();
    });

    it('returns null for a user with no active membership', async () => {
      expect(await defaultWorkspace({ id: newId('usr'), name: 'X' })).toBeNull();
      expect(await defaultWorkspace({ id: 'usr_bad', name: 'X' })).toBeNull();
    });
  });
});
