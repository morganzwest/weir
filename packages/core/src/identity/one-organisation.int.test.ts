// One organisation per install (ADR 0004, FR-01): sign-up creates the first organisation and then
// closes, however many people finish at the same moment. The suite's other files create several
// organisations and run with WEIR_ORGANISATIONS=many (vitest.integration.config.ts); this one
// turns the switch off, as on a real install.

import {
  closeDatabase,
  configureDatabase,
  members,
  type OrgId,
  organisations,
  runMigrations,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type SignUp, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptInvitationAsNewUser } from '../members/accept';
import { inviteMembers } from '../members/members';
import { isSignUpOpen } from './install';
import { signUpOwner } from './sign-up';

const deps = { hashPassword: async (password: string) => `test-hash:${password.length}` };
const system = { kind: 'system', id: 'test', label: 'Install test' };

let counter = 0;
function input(organisationName: string, email?: string): SignUp {
  counter += 1;
  return signUpSchema.parse({
    name: 'Morgan West',
    email: email ?? `owner${counter}@nqg.example`,
    password: 'correct horse battery staple',
    organisationName,
    terms: true,
  });
}

describe('signUpOwner on a real install', () => {
  let pg: TestPostgres;

  const count = async (table: 'organisations' | 'users' | 'workspaces' | 'members') =>
    Number(await pg.psql(`select count(*) from ${table}`));

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  beforeEach(() => {
    vi.stubEnv('WEIR_ORGANISATIONS', '');
  });

  it('leaves sign-up open when the first attempt fails part way', async () => {
    await expect(
      signUpOwner(input('Doomed'), {
        ...deps,
        afterProvision: async () => {
          throw new Error('provisioning failed');
        },
      }),
    ).rejects.toThrow('provisioning failed');
    expect(await isSignUpOpen()).toBe(true);
  });

  it('lets exactly one of many simultaneous sign-ups succeed and writes nothing for the rest', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => signUpOwner(input(`Race ${i}`), deps)),
    );
    expect(results.filter((r) => r.kind === 'created')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'closed')).toHaveLength(7);
    expect(await count('organisations')).toBe(1);
    expect(await count('workspaces')).toBe(1);
    expect(await count('members')).toBe(1);
    expect(await count('users')).toBe(1);
    expect(await isSignUpOpen()).toBe(false);
  });

  it('refuses a later sign-up the same way for a new and a known email', async () => {
    const known = await pg.psql('select email from users limit 1');
    expect(await signUpOwner(input('Late'), deps)).toEqual({ kind: 'closed' });
    expect(await signUpOwner(input('Late', known), deps)).toEqual({ kind: 'closed' });
    expect(await count('users')).toBe(1);
  });

  it('still lets people join by invitation', async () => {
    const [orgId, workspaceId, userId] = (
      await pg.psql(
        "select o.id || ',' || o.primary_workspace_id || ',' || m.user_id from organisations o join members m on m.org_id = o.id",
      )
    ).split(',') as [OrgId, WorkspaceId, UserId];
    const owner = {
      tenant: {
        orgId,
        workspaceIds: [workspaceId],
        userId,
        actor: { kind: 'user', id: userId, label: 'Owner' },
      },
      role: 'owner',
      user: { id: userId, name: 'Owner' },
    };
    let url = '';
    await inviteMembers(
      owner,
      { emails: 'invited@nqg.example', role: 'builder' },
      {
        baseUrl: 'https://app.example.test',
        sendInvitation: async (email) => {
          url = email.url;
        },
      },
    );
    const joined = await acceptInvitationAsNewUser(
      { token: url.split('/').at(-1), name: 'Invited Person', password: 'a long enough password' },
      deps,
    );
    expect(joined.orgId).toBe(orgId);
    expect(await count('members')).toBe(2);
    expect(await count('organisations')).toBe(1);
  });

  it('keeps an install that already has several organisations working, with sign-up closed', async () => {
    vi.stubEnv('WEIR_ORGANISATIONS', 'many');
    const second = await signUpOwner(input('Second'), deps);
    if (second.kind !== 'created') throw new Error('expected a second organisation');
    vi.stubEnv('WEIR_ORGANISATIONS', '');

    const ctx: TenantCtx = {
      orgId: second.orgId,
      workspaceIds: [second.workspaceId],
      actor: system,
    };
    const seen = await withTenant(ctx, async (tx) => ({
      orgs: await tx.select({ id: organisations.id }).from(organisations),
      members: await tx.select({ id: members.id }).from(members),
    }));
    expect(seen).toEqual({ orgs: [{ id: second.orgId }], members: [{ id: second.memberId }] });
    expect(await signUpOwner(input('Third'), deps)).toEqual({ kind: 'closed' });
  });

  it('refuses the test-only switch in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('WEIR_ORGANISATIONS', 'many');
    await expect(signUpOwner(input('Hosted'), deps)).rejects.toThrow('not allowed in production');
    expect(await count('organisations')).toBe(2);
  });
});
