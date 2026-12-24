// SCIM 2.0 end to end (T7.4, FR-13, ADR 0003): the api with the real core services and Postgres,
// replaying a subset of the Microsoft Entra SCIM validator's requests and Okta's, plus RFC 7644
// examples: discovery, authentication, create, filters, PATCH (string booleans, the work email
// path, path-less replace), PUT, deprovisioning with session revocation, groups with member add
// and remove, group-to-role mapping, Owner protection, linking an existing membership, token
// rotation and revocation, tenant isolation, and ledger entries without personal data.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  closeDatabase,
  createScimToken,
  revokeScimToken,
  rotateScimToken,
  type SignUpCreated,
  setScimGroupRole,
  signUpOwner,
} from '@weir/core';
import { signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScimRateLimiter } from './routes/scim';
import { buildServer } from './server';

const migrateScript = fileURLToPath(
  new URL('../../../packages/db/scripts/migrate.ts', import.meta.url),
);

async function migrate(ownerUrl: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', migrateScript], {
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}

const logger = createLogger({ serviceName: 'weir-api-int-test', level: 'warn' });
const SCIM = 'application/scim+json';
const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';

async function newOrg(tag: string): Promise<SignUpCreated> {
  const result = await signUpOwner(
    signUpSchema.parse({
      name: `Owner ${tag}`,
      email: `owner-${tag}@scim.example`,
      password: 'correct horse battery staple',
      organisationName: `Org ${tag}`,
      terms: true,
    }),
    { hashPassword: async (password) => `test-hash:${password.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const ownerActor = (org: SignUpCreated) => ({
  tenant: {
    orgId: org.orgId,
    workspaceIds: [org.workspaceId],
    userId: org.userId,
    actor: { kind: 'user' as const, id: org.userId, label: 'Owner' },
  },
  role: 'owner',
  user: { id: org.userId, name: 'Owner' },
});

describe('SCIM 2.0 against Postgres', () => {
  let db: TestPostgres;
  let app: FastifyInstance;
  let org: SignUpCreated;
  let other: SignUpCreated;
  let token: string;
  let otherToken: string;

  beforeAll(async () => {
    db = await startPostgres({ migrate });
    process.env.DATABASE_URL = db.appUrl;
    process.env.DATABASE_OWNER_URL = db.ownerUrl;
    org = await newOrg('a');
    other = await newOrg('b');
    token = (await createScimToken(ownerActor(org), {})).token;
    otherToken = (await createScimToken(ownerActor(other), { expiresInDays: 30 })).token;
    app = await buildServer({ logger, publicUrl: 'https://api.weir.test' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await closeDatabase();
    await db?.stop();
  });

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    body?: unknown,
    bearer: string | null = token,
  ) =>
    app.inject({
      method,
      url: `/scim/v2${url}`,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body === undefined ? {} : { 'content-type': SCIM }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  const sql = (query: string) => db.psql(query);
  const memberField = async (id: string, field: 'role' | 'status') =>
    (await sql(`select ${field} from members where id = '${id}'`)).trim();

  const entraUser = (suffix: string) => ({
    schemas: [USER, 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'],
    externalId: `ext-${suffix}`,
    userName: `Test_User_${suffix}@NQG.example`,
    active: true,
    emails: [{ primary: true, type: 'work', value: `Test_User_${suffix}@nqg.example` }],
    meta: { resourceType: 'User' },
    name: { formatted: 'Amelia Hart', familyName: 'Hart', givenName: 'Amelia' },
    roles: [],
    'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User': { department: 'Front desk' },
  });

  let userA = '';
  let userB = '';

  it('serves the discovery documents without a token', async () => {
    const config = await call('GET', '/ServiceProviderConfig', undefined, null);
    expect(config.statusCode).toBe(200);
    expect(config.headers['content-type']).toContain('application/scim+json');
    expect(config.json()).toMatchObject({
      patch: { supported: true },
      bulk: { supported: false },
      filter: { supported: true, maxResults: 200 },
      authenticationSchemes: [{ type: 'oauthbearertoken' }],
    });
    const types = (await call('GET', '/ResourceTypes', undefined, null)).json();
    expect(types.Resources.map((t: { id: string }) => t.id)).toEqual(['User', 'Group']);
    const schemas = (await call('GET', '/Schemas', undefined, null)).json();
    expect(schemas.totalResults).toBe(2);
    expect((await call('GET', `/Schemas/${USER}`, undefined, null)).json().name).toBe('User');
  });

  it('refuses missing, wrong and malformed tokens with the SCIM error schema', async () => {
    const missing = await call('GET', '/Users', undefined, null);
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['www-authenticate']).toContain('Bearer');
    expect(missing.json()).toMatchObject({ schemas: [ERROR], status: '401' });
    expect((await call('GET', '/Users', undefined, `${token.slice(0, -2)}xx`)).statusCode).toBe(
      401,
    );
    expect((await call('GET', '/Users', undefined, 'cdt_notascimtoken')).statusCode).toBe(401);
  });

  it('creates a user as Entra does, then refuses the same userName again', async () => {
    expect(
      (
        await call(
          'GET',
          `/Users?filter=${encodeURIComponent('userName eq "Test_User_a@NQG.example"')}`,
        )
      ).json(),
    ).toMatchObject({ totalResults: 0, Resources: [] });
    const created = await call('POST', '/Users', entraUser('a'));
    expect(created.statusCode).toBe(201);
    const body = created.json();
    userA = body.id;
    expect(userA).toMatch(/^mem_/);
    expect(created.headers.location).toBe(`https://api.weir.test/scim/v2/Users/${userA}`);
    expect(body).toMatchObject({
      schemas: [USER],
      userName: 'test_user_a@nqg.example',
      externalId: 'ext-a',
      active: true,
      displayName: 'Amelia Hart',
      name: { givenName: 'Amelia', familyName: 'Hart' },
      emails: [{ value: 'test_user_a@nqg.example', type: 'work', primary: true }],
      meta: { resourceType: 'User' },
    });
    expect(await memberField(userA, 'role')).toBe('viewer');
    const again = await call('POST', '/Users', entraUser('a'));
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ schemas: [ERROR], status: '409', scimType: 'uniqueness' });
  });

  it('filters users by userName (any case), externalId, displayName and the work email', async () => {
    const filters = [
      'userName eq "TEST_USER_A@nqg.example"',
      'externalId eq "ext-a"',
      'displayName sw "amelia"',
      'emails[type eq "work"].value eq "test_user_a@nqg.example"',
    ];
    for (const filter of filters) {
      const list = (await call('GET', `/Users?filter=${encodeURIComponent(filter)}`)).json();
      expect(list).toMatchObject({ totalResults: 1, startIndex: 1, itemsPerPage: 1 });
      expect(list.Resources[0].id).toBe(userA);
    }
    const bad = await call('GET', `/Users?filter=${encodeURIComponent('title co "x"')}`);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().scimType).toBe('invalidFilter');
    const paged = (await call('GET', '/Users?startIndex=1&count=1')).json();
    expect(paged.totalResults).toBe(2); // the owner and the new user
    expect(paged.itemsPerPage).toBe(1);
  });

  it('gets a user by id and answers 404 for unknown ones', async () => {
    expect((await call('GET', `/Users/${userA}`)).json().id).toBe(userA);
    const missing = await call('GET', '/Users/mem_01kbqz3t5ee8j9w0r5w1y2z3a4');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ schemas: [ERROR], status: '404' });
  });

  it('applies Entra PATCH operations', async () => {
    const patched = await call('PATCH', `/Users/${userA}`, {
      schemas: [PATCH_OP],
      Operations: [
        { op: 'Replace', path: 'name.familyName', value: 'Hart-Jones' },
        { op: 'Add', path: 'externalId', value: 'ext-a2' },
        { op: 'Replace', path: 'emails[type eq "work"].value', value: 'test_user_a@nqg.example' },
        { op: 'Add', path: 'title', value: 'Duty manager' },
      ],
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      externalId: 'ext-a2',
      name: { givenName: 'Amelia', familyName: 'Hart-Jones' },
    });
  });

  it('deactivates with Entra string booleans and the Okta path-less replace, revoking sessions', async () => {
    const userId = (await sql(`select user_id from members where id = '${userA}'`)).trim();
    await sql(
      `insert into sessions (id, token, user_id, expires_at) values ('ses-a', 'tok-a', '${userId}', now() + interval '1 day')`,
    );
    const off = await call('PATCH', `/Users/${userA}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
    });
    expect(off.json().active).toBe(false);
    expect(await memberField(userA, 'status')).toBe('suspended');
    expect((await sql(`select count(*) from sessions where user_id = '${userId}'`)).trim()).toBe(
      '0',
    );
    const on = await call('PATCH', `/Users/${userA}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: 'replace', value: { active: true } }],
    });
    expect(on.json().active).toBe(true);
    expect(await memberField(userA, 'status')).toBe('active');
  });

  it('replaces a user with PUT', async () => {
    const put = await call('PUT', `/Users/${userA}`, {
      schemas: [USER],
      userName: 'test_user_a@nqg.example',
      name: { givenName: 'Amy', familyName: 'Hart' },
      active: true,
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ displayName: 'Amy Hart' });
    expect(put.json().externalId).toBeUndefined();
  });

  it('maps groups to roles: highest mapped role wins, removal falls back to the default', async () => {
    userB = (await call('POST', '/Users', entraUser('b'))).json().id;
    const group = await call('POST', '/Groups', {
      schemas: [GROUP],
      displayName: 'Front office',
      externalId: 'grp-ext-1',
      members: [{ value: userA }],
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id as string;
    expect(group.json().members).toEqual([
      expect.objectContaining({ value: userA, $ref: expect.stringContaining(userA) }),
    ]);
    expect(
      (await call('POST', '/Groups', { schemas: [GROUP], displayName: 'front OFFICE' })).statusCode,
    ).toBe(409);

    const listed = (
      await call(
        'GET',
        `/Groups?filter=${encodeURIComponent('displayName eq "Front office"')}&excludedAttributes=members`,
      )
    ).json();
    expect(listed.totalResults).toBe(1);
    expect(listed.Resources[0].members).toBeUndefined();

    // Entra adds a member.
    const added = await call('PATCH', `/Groups/${groupId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: 'Add', path: 'members', value: [{ value: userB }] }],
    });
    expect(
      added
        .json()
        .members.map((m: { value: string }) => m.value)
        .sort(),
    ).toEqual([userA, userB].sort());

    // The admin maps the group to Builder in Settings: both members follow.
    const mapped = await setScimGroupRole(ownerActor(org), { groupId, role: 'builder' });
    expect(mapped.changedMembers).toBe(2);
    expect(await memberField(userA, 'role')).toBe('builder');
    // A second group mapped to Approver does not lower anyone.
    const second = (
      await call('POST', '/Groups', {
        schemas: [GROUP],
        displayName: 'Approvers',
        members: [{ value: userB }],
      })
    ).json().id as string;
    await setScimGroupRole(ownerActor(org), { groupId: second, role: 'approver' });
    expect(await memberField(userB, 'role')).toBe('builder');

    // Okta removes a member with a filtered path: A falls back to the default role.
    await call('PATCH', `/Groups/${groupId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: 'remove', path: `members[value eq "${userA}"]` }],
    });
    expect(await memberField(userA, 'role')).toBe('viewer');
    expect(await memberField(userB, 'role')).toBe('builder');

    // Deleting the group leaves B with the Approver group.
    expect((await call('DELETE', `/Groups/${groupId}`)).statusCode).toBe(204);
    expect(await memberField(userB, 'role')).toBe('approver');
    expect((await call('GET', `/Groups/${groupId}`)).statusCode).toBe(404);

    // The user resource lists its groups.
    expect((await call('GET', `/Users/${userB}`)).json().groups).toEqual([
      expect.objectContaining({ value: second, display: 'Approvers' }),
    ]);
  });

  it('never changes an Owner', async () => {
    const owner = (
      await call('GET', `/Users?filter=${encodeURIComponent('userName eq "owner-a@scim.example"')}`)
    ).json().Resources[0];
    expect(owner.active).toBe(true);
    const patch = await call('PATCH', `/Users/${owner.id}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: 'replace', path: 'active', value: false }],
    });
    expect(patch.statusCode).toBe(403);
    expect(patch.json().detail).toBe('Owners are managed in Weir.');
    expect((await call('DELETE', `/Users/${owner.id}`)).statusCode).toBe(403);
    expect(
      (await call('POST', '/Users', { schemas: [USER], userName: 'owner-a@scim.example' }))
        .statusCode,
    ).toBe(409);
  });

  it('links a membership made in Weir without renaming the account or changing its role', async () => {
    await sql(
      `insert into users (id, name, email, email_verified) values ('usr_01kbqz3t5ee8j9w0r5w1y2z3b1', 'Invited Person', 'invited@nqg.example', true);
       insert into members (id, org_id, user_id, role, status) values ('mem_01kbqz3t5ee8j9w0r5w1y2z3b1', '${org.orgId}', 'usr_01kbqz3t5ee8j9w0r5w1y2z3b1', 'builder', 'active');`,
    );
    const linked = await call('POST', '/Users', {
      schemas: [USER],
      userName: 'Invited@NQG.example',
      externalId: 'ext-inv',
      name: { givenName: 'Renamed', familyName: 'ByIdP' },
    });
    expect(linked.statusCode).toBe(201);
    expect(linked.json()).toMatchObject({
      id: 'mem_01kbqz3t5ee8j9w0r5w1y2z3b1',
      displayName: 'Invited Person',
      externalId: 'ext-inv',
    });
    expect(await memberField('mem_01kbqz3t5ee8j9w0r5w1y2z3b1', 'role')).toBe('builder');
  });

  it('links or renames accounts only on the organisation’s verified domains (D-168)', async () => {
    // Another organisation's account is not attached without the person accepting an invitation.
    const foreign = await call('POST', '/Users', {
      schemas: [USER],
      userName: 'owner-b@scim.example',
    });
    expect(foreign.statusCode).toBe(409);
    expect(foreign.json()).toMatchObject({ scimType: 'uniqueness' });
    expect(
      (
        await sql(
          `select count(*) from members m join users u on u.id = m.user_id
            where m.org_id = '${org.orgId}' and u.email = 'owner-b@scim.example'`,
        )
      ).trim(),
    ).toBe('0');

    const mover = (
      await call('POST', '/Users', { schemas: [USER], userName: 'mover@prep.example' })
    ).json().id as string;
    const userId = (await sql(`select user_id from members where id = '${mover}'`)).trim();
    const rename = (userName: string) =>
      call('PATCH', `/Users/${mover}`, {
        schemas: [PATCH_OP],
        Operations: [{ op: 'replace', path: 'userName', value: userName }],
      });
    const refused = await rename('ceo@victim.example');
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ scimType: 'mutability' });
    expect((await sql(`select email from users where id = '${userId}'`)).trim()).toBe(
      'mover@prep.example',
    );

    // On a verified domain the move is allowed, and nothing set up for the old address survives.
    await sql(
      `insert into sso_domains (org_id, domain, verification_token, verified_at) values ('${org.orgId}', 'owned.example', 'tok', now());
       insert into accounts (id, user_id, account_id, provider_id, password) values ('acc-mover', '${userId}', '${userId}', 'credential', 'hash');
       insert into sessions (id, token, user_id, expires_at) values ('ses-mover', 'tok-mover', '${userId}', now() + interval '1 day');`,
    );
    const moved = await rename('mover@owned.example');
    expect(moved.statusCode).toBe(200);
    expect(moved.json().userName).toBe('mover@owned.example');
    expect(
      (
        await sql(
          `select (select count(*) from accounts where user_id = '${userId}')
                + (select count(*) from sessions where user_id = '${userId}')`,
        )
      ).trim(),
    ).toBe('0');

    // An existing account on a verified domain is linked.
    await sql(
      `insert into users (id, name, email, email_verified) values ('usr_01kbqz3t5ee8j9w0r5w1y2z3c1', 'Domain Person', 'known@owned.example', true)`,
    );
    const linked = await call('POST', '/Users', {
      schemas: [USER],
      userName: 'known@owned.example',
    });
    expect(linked.statusCode).toBe(201);
  });

  it('deprovisions with DELETE: membership removed and sessions revoked', async () => {
    const userId = (await sql(`select user_id from members where id = '${userB}'`)).trim();
    await sql(
      `insert into sessions (id, token, user_id, expires_at) values ('ses-b', 'tok-b', '${userId}', now() + interval '1 day')`,
    );
    expect((await call('DELETE', `/Users/${userB}`)).statusCode).toBe(204);
    expect((await call('GET', `/Users/${userB}`)).statusCode).toBe(404);
    expect((await sql(`select count(*) from members where id = '${userB}'`)).trim()).toBe('0');
    expect((await sql(`select count(*) from sessions where user_id = '${userId}'`)).trim()).toBe(
      '0',
    );
  });

  it('keeps each organisation to its own users', async () => {
    expect((await call('GET', `/Users/${userA}`, undefined, otherToken)).statusCode).toBe(404);
    const list = (await call('GET', '/Users', undefined, otherToken)).json();
    expect(list.totalResults).toBe(1);
    expect(
      (
        await call(
          'PATCH',
          `/Users/${userA}`,
          { Operations: [{ op: 'replace', path: 'active', value: false }] },
          otherToken,
        )
      ).statusCode,
    ).toBe(404);
  });

  it('writes ledger entries as SCIM that name no person', async () => {
    const rows = (
      await sql(
        `select type || '|' || summary || '|' || (actor->>'label') from ledger_entries
          where org_id = '${org.orgId}' and actor->>'label' = 'SCIM' order by seq`,
      )
    )
      .trim()
      .split('\n');
    expect(rows).toEqual(
      expect.arrayContaining([
        'member.joined|Member provisioned by SCIM as Viewer|SCIM',
        'member.removed|Member deactivated by SCIM|SCIM',
        'member.joined|Member reactivated by SCIM|SCIM',
        'member.role|Role changed to Approver by SCIM group mapping|SCIM',
        'member.removed|Member removed by SCIM|SCIM',
      ]),
    );
    // Mapping changes in Settings are the admin's entries.
    const mapping = await sql(
      `select type || '|' || summary from ledger_entries
        where org_id = '${org.orgId}' and actor->>'kind' = 'user' and type in ('sso.updated', 'member.role')
        order by seq`,
    );
    expect(mapping).toContain('sso.updated|SCIM group mapped to Builder');
    expect(mapping).toContain('member.role|Role changed to Builder by SCIM group mapping');
    const all = await sql(
      `select summary || payload::text from ledger_entries where org_id = '${org.orgId}'`,
    );
    expect(all).not.toMatch(/nqg\.example|Amelia|Hart|Invited Person/);
  });

  it('rotates with an overlapping token and stops working once revoked', async () => {
    const tokens = (await sql(`select id from scim_tokens where org_id = '${org.orgId}'`)).trim();
    const rotated = await rotateScimToken(ownerActor(org), { tokenId: tokens });
    expect((await call('GET', '/Users', undefined, rotated.token)).statusCode).toBe(200);
    expect((await call('GET', '/Users')).statusCode).toBe(200);
    await expect(createScimToken(ownerActor(org), {})).rejects.toThrow(/Two tokens/);
    await revokeScimToken(ownerActor(org), { tokenId: tokens });
    expect((await call('GET', '/Users')).statusCode).toBe(401);
    expect((await call('GET', '/Users', undefined, rotated.token)).statusCode).toBe(200);
  });
});

describe('ScimRateLimiter', () => {
  it('allows the budget per minute and then asks the client to wait', () => {
    const limiter = new ScimRateLimiter(2);
    expect(limiter.take('t', 0)).toBe(0);
    expect(limiter.take('t', 1000)).toBe(0);
    expect(limiter.take('t', 2000)).toBe(58);
    expect(limiter.take('u', 2000)).toBe(0);
    expect(limiter.take('t', 60_000)).toBe(0);
  });
});
