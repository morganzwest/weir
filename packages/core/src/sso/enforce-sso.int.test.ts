// "Enforce SSO" against the real Better Auth configuration, migrations and roles (FR-10, FR-11,
// FR-12, ADR 0003): which sign-in methods each person may use, which sessions end when it is
// switched on, and what keeps the break-glass Owner able to sign in. No identity provider is needed:
// sso.int.test.ts covers SAML itself.

import { readFileSync } from 'node:fs';
import { createAuth, normaliseRecoveryCode, totpSecretFromUri } from '@weir/auth';
import {
  closeDatabase,
  configureDatabase,
  type MemberId,
  newId,
  runMigrations,
  schema,
  type UserId,
  withTenant,
} from '@weir/db';
import { MEMBERS_COPY, SSO_COPY } from '@weir/schemas';
import {
  createTestPasskey,
  startPostgres,
  type TestPasskey,
  type TestPostgres,
  totpCode,
} from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { resolveWorkspaceAccess, userActor } from '../identity/tenancy';
import { organisationsRequiringTwoFactor } from '../identity/two-factor';
import { changeMemberRole, type MembersActor, removeMember } from '../members/members';
import {
  addSsoDomain,
  type SsoActor,
  saveSsoConnection,
  updateSsoAccess,
  verifySsoDomain,
} from './sso';

const BASE_URL = 'http://localhost:3000';
const PASSWORD = 'correct horse battery staple';
const CERTIFICATE = readFileSync(new URL('./fixtures/idp-signing.pem', import.meta.url), 'utf8');
const REFUSED = { statusCode: 403, body: { code: 'SSO_REQUIRED', message: SSO_COPY.required } };
const silent = { debug() {}, info() {}, warn() {}, error() {} };

interface Person {
  userId: UserId;
  memberId: MemberId;
  email: string;
  passkey: TestPasskey;
}

/** Adds the cookies a response sets to `jar`. */
function keepCookies(headers: Headers, jar: Map<string, string>) {
  for (const line of headers.getSetCookie()) {
    const pair = line.split(';')[0] ?? '';
    const at = pair.indexOf('=');
    if (at === pair.length - 1 || /max-age=0/i.test(line)) jar.delete(pair.slice(0, at));
    else jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
}

const withCookies = (jar: Map<string, string>) =>
  new Headers({
    cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
    'x-forwarded-for': '198.51.100.9',
  });

describe('Enforce SSO', () => {
  let pg: TestPostgres;
  let identity: ReturnType<typeof createAuth>;
  let counter = 0;

  async function signUp(domain: string): Promise<SignUpCreated & { email: string }> {
    counter += 1;
    const email = `owner${counter}@${domain}`;
    const ctx = await identity.auth.$context;
    const created = await signUpOwner(
      { name: 'Owner', email, password: PASSWORD, organisationName: `Org ${counter}` },
      { hashPassword: (password) => ctx.password.hash(password), requireMfa: false },
    );
    if (created.kind !== 'created') throw new Error('sign-up failed');
    await withTenant(tenantOf(created), (tx) =>
      tx
        .update(schema.users)
        .set({ emailVerified: true })
        .where(eq(schema.users.id, created.userId)),
    );
    return { ...created, email };
  }

  const tenantOf = (org: SignUpCreated) => ({
    orgId: org.orgId,
    workspaceIds: [org.workspaceId],
    userId: org.userId,
    actor: userActor(org.userId, 'Owner'),
  });
  const actorOf = (org: SignUpCreated): SsoActor => ({ tenant: tenantOf(org), role: 'owner' });

  async function addPasskey(org: SignUpCreated, userId: UserId): Promise<TestPasskey> {
    const passkey = createTestPasskey({ rpId: 'localhost', origin: BASE_URL });
    await withTenant(tenantOf(org), (tx) =>
      tx.insert(schema.passkeys).values({
        id: `pk-${passkey.credentialId}`,
        publicKey: passkey.publicKey,
        userId,
        credentialID: passkey.credentialId,
        counter: 0,
        deviceType: 'multiDevice',
        backedUp: true,
      }),
    );
    return passkey;
  }

  /** A member with a password and a passkey. */
  async function addMember(org: SignUpCreated, domain: string, role: string): Promise<Person> {
    counter += 1;
    const userId = newId('usr');
    const memberId = newId('mem');
    const email = `member${counter}@${domain}`;
    const password = await (await identity.auth.$context).password.hash(PASSWORD);
    await withTenant(tenantOf(org), async (tx) => {
      await tx
        .insert(schema.users)
        .values({ id: userId, name: `Member ${counter}`, email, emailVerified: true });
      await tx.insert(schema.accounts).values({
        id: `acc-${userId}`,
        userId,
        accountId: userId,
        providerId: 'credential',
        password,
      });
      await tx
        .insert(schema.members)
        .values({ id: memberId, orgId: org.orgId, userId, role, status: 'active' });
    });
    return { userId, memberId, email, passkey: await addPasskey(org, userId) };
  }

  const signInWithPassword = (email: string) =>
    identity.auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: new Headers({ 'x-forwarded-for': '198.51.100.9' }),
      returnHeaders: true,
    });

  async function signInWithPasskey(passkey: TestPasskey) {
    const jar = new Map<string, string>();
    const { headers, response: options } =
      await identity.auth.api.generatePasskeyAuthenticationOptions({
        headers: withCookies(jar),
        returnHeaders: true,
      });
    keepCookies(headers, jar);
    return identity.auth.api.verifyPasskeyAuthentication({
      headers: withCookies(jar),
      // biome-ignore lint/suspicious/noExplicitAny: the plugin validates the WebAuthn response itself.
      body: { response: passkey.answer((options as { challenge: string }).challenge) as any },
    });
  }

  const signInWithSso = (userId: UserId) =>
    identity.auth.api.createSsoSession({ body: { userId } });

  /** How each of the person's live sessions was created, sorted. */
  async function sessionsOf(org: SignUpCreated, userId: UserId) {
    const rows = await withTenant(tenantOf(org), (tx) =>
      tx
        .select({ method: schema.sessions.authMethod })
        .from(schema.sessions)
        .where(eq(schema.sessions.userId, userId)),
    );
    return rows.map((row) => row.method).sort();
  }

  /** An organisation with an identity provider, SSO enabled and `domain` verified. */
  async function organisationWithSso(domain: string) {
    const org = await signUp(domain);
    const actor = actorOf(org);
    await saveSsoConnection(actor, {
      source: 'manual',
      idpEntityId: 'https://idp.example/entity',
      idpSsoUrl: 'https://idp.example/saml2',
      certificate: CERTIFICATE,
      attributeMap: { email: 'email', firstName: '', lastName: '', displayName: '' },
      jitEnabled: true,
      jitDefaultRole: 'viewer',
    });
    await verify(actor, domain);
    await updateSsoAccess(actor, { enabled: true, enforced: false, breakGlassUserId: null });
    return org;
  }

  async function verify(actor: SsoActor, domain: string) {
    const { record } = await addSsoDomain(actor, { domain });
    await verifySsoDomain(actor, { domain }, { resolveTxt: async () => [[record]] });
  }

  const enforce = (org: SignUpCreated, breakGlassUserId: UserId) =>
    updateSsoAccess(actorOf(org), {
      enabled: true,
      enforced: true,
      breakGlassUserId,
      confirmEnforce: true,
    });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    identity = createAuth({
      baseUrl: BASE_URL,
      secret: 'test-secret-test-secret-test-secret-4321',
      sendEmail: async () => {},
      logger: silent,
      breachCheck: false,
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('allows only SSO for the verified domain, and both other methods for the break-glass owner', async () => {
    const org = await organisationWithSso('rules.test');
    const ownerPasskey = await addPasskey(org, org.userId);
    const member = await addMember(org, 'rules.test', 'builder');
    const secondOwner = await addMember(org, 'rules.test', 'owner');
    // An address outside the verified domains cannot use this organisation's SSO.
    const outside = await addMember(org, 'contractor.test', 'viewer');
    // A person of an organisation that does not enforce SSO.
    const other = await signUp('unrelated.test');
    const otherPasskey = await addPasskey(other, other.userId);

    await signInWithPasskey(member.passkey);
    expect(await sessionsOf(org, member.userId)).toEqual(['passkey']);
    await enforce(org, org.userId);

    for (const person of [member, secondOwner]) {
      await expect(signInWithPasskey(person.passkey)).rejects.toMatchObject(REFUSED);
      await expect(signInWithPassword(person.email)).rejects.toMatchObject(REFUSED);
      expect(await sessionsOf(org, person.userId)).toEqual([]);
      await signInWithSso(person.userId);
      expect(await sessionsOf(org, person.userId)).toEqual(['sso']);
    }
    // The rule holds for any code that creates a session, not only for the sign-in endpoints.
    const { internalAdapter } = await identity.auth.$context;
    await expect(internalAdapter.createSession(member.userId)).rejects.toMatchObject(REFUSED);

    await signInWithPasskey(ownerPasskey);
    await signInWithPassword(org.email);
    expect(await sessionsOf(org, org.userId)).toEqual(['passkey', 'password']);
    await signInWithPasskey(outside.passkey);
    await signInWithPassword(outside.email);
    expect(await sessionsOf(org, outside.userId)).toEqual(['passkey', 'password']);
    await signInWithPasskey(otherPasskey);
    expect(await sessionsOf(other, other.userId)).toEqual(['passkey']);

    // Turning SSO off lifts the rule.
    await updateSsoAccess(actorOf(org), {
      enabled: false,
      enforced: false,
      breakGlassUserId: null,
    });
    await signInWithPasskey(member.passkey);
    expect(await sessionsOf(org, member.userId)).toEqual(['passkey', 'sso']);
  });

  it('ends the sessions it no longer allows when switched on, and keeps the others', async () => {
    const org = await organisationWithSso('sessions.test');
    const breakGlass = await addMember(org, 'sessions.test', 'owner');
    const member = await addMember(org, 'sessions.test', 'builder');
    const outside = await addMember(org, 'sessions-contractor.test', 'viewer');
    const everyone = [{ userId: org.userId, email: org.email }, breakGlass, member, outside];
    for (const person of everyone) {
      await signInWithPassword(person.email);
      await signInWithSso(person.userId);
    }
    await signInWithPasskey(member.passkey);
    // A session from before the sign-in method was recorded.
    await withTenant(tenantOf(org), (tx) =>
      tx.insert(schema.sessions).values({
        id: `ses-${member.userId}`,
        userId: member.userId,
        token: `tok-${member.userId}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    );

    // The first owner switches it on and names the second one.
    await enforce(org, breakGlass.userId);
    expect(await sessionsOf(org, org.userId)).toEqual(['sso']);
    expect(await sessionsOf(org, member.userId)).toEqual(['sso']);
    expect(await sessionsOf(org, breakGlass.userId)).toEqual(['password', 'sso']);
    expect(await sessionsOf(org, outside.userId)).toEqual(['password', 'sso']);

    // A domain verified later is covered from then on.
    await verify(actorOf(org), 'sessions-contractor.test');
    expect(await sessionsOf(org, outside.userId)).toEqual(['sso']);

    // Another break-glass owner: the earlier one keeps only SSO.
    await addPasskey(org, org.userId);
    await enforce(org, org.userId);
    expect(await sessionsOf(org, breakGlass.userId)).toEqual(['sso']);
    await expect(signInWithPasskey(breakGlass.passkey)).rejects.toMatchObject(REFUSED);
  });

  it('refuses a code or recovery code for a sign-in that started before', async () => {
    const org = await organisationWithSso('codes.test');
    await addPasskey(org, org.userId);
    const member = await addMember(org, 'codes.test', 'builder');

    // Set up an authenticator, as Profile and security does.
    const jar = new Map<string, string>();
    keepCookies((await signInWithPassword(member.email)).headers, jar);
    const setUp = await identity.auth.api.enableTwoFactor({
      body: { password: PASSWORD, method: 'totp' },
      headers: withCookies(jar),
    });
    if (setUp.method !== 'totp') throw new Error('expected an authenticator set-up');
    const secret = totpSecretFromUri(setUp.totpURI) ?? '';
    await identity.auth.api.verifyTOTP({
      body: { code: totpCode(secret) },
      headers: withCookies(jar),
    });

    // Two sign-ins wait for a code when SSO is enforced.
    const pending = [new Map<string, string>(), new Map<string, string>()] as const;
    for (const waiting of pending) {
      keepCookies((await signInWithPassword(member.email)).headers, waiting);
    }
    await enforce(org, org.userId);
    await expect(
      identity.auth.api.verifyTOTP({
        body: { code: totpCode(secret) },
        headers: withCookies(pending[0]),
      }),
    ).rejects.toMatchObject(REFUSED);
    await expect(
      identity.auth.api.verifyBackupCode({
        body: { code: normaliseRecoveryCode(setUp.backupCodes[0] ?? '') },
        headers: withCookies(pending[1]),
      }),
    ).rejects.toMatchObject(REFUSED);
    expect(await sessionsOf(org, member.userId)).toEqual([]);
  });

  it('needs two-factor for the break-glass owner, when chosen and afterwards', async () => {
    const org = await organisationWithSso('factor.test');
    const member = await addMember(org, 'factor.test', 'builder');
    await expect(enforce(org, org.userId)).rejects.toMatchObject({
      issues: [{ path: 'breakGlassUserId', message: SSO_COPY.breakGlassNeedsTwoFactor }],
    });
    await addPasskey(org, org.userId);
    await enforce(org, org.userId);

    // Without a second factor later on they can still sign in, and are then sent to set-up.
    await withTenant(tenantOf(org), (tx) =>
      tx.delete(schema.passkeys).where(eq(schema.passkeys.userId, org.userId)),
    );
    await signInWithPassword(org.email);
    expect(await sessionsOf(org, org.userId)).toEqual(['password']);
    const requireMfa = async (userId: UserId) =>
      (await resolveWorkspaceAccess({ id: userId, name: 'X' }, org.slug, org.workspaceId))?.org
        .requireMfa;
    expect(await requireMfa(org.userId)).toBe(true);
    expect(await organisationsRequiringTwoFactor({ id: org.userId, name: 'X' })).toHaveLength(1);
    // The organisation's own setting is off, so nobody else is asked.
    expect(await requireMfa(member.userId)).toBe(false);

    // Saving again without a change does not ask for it, and neither does switching it off.
    expect((await enforce(org, org.userId)).changed).toEqual([]);
    await updateSsoAccess(actorOf(org), { enabled: true, enforced: false, breakGlassUserId: null });
    expect(await requireMfa(org.userId)).toBe(false);
  });

  it('always leaves an owner who can sign in without the identity provider', async () => {
    const org = await organisationWithSso('recover.test');
    await addPasskey(org, org.userId);
    const second = await addMember(org, 'recover.test', 'owner');
    const member = await addMember(org, 'recover.test', 'admin');
    await enforce(org, org.userId);

    // The break-glass owner stays an owner until another one is chosen.
    const actor: MembersActor = {
      tenant: { ...tenantOf(org), userId: second.userId },
      role: 'owner',
      user: { id: second.userId, name: 'Second' },
    };
    const refused = { detail: MEMBERS_COPY.breakGlassOwner };
    await expect(
      changeMemberRole(actor, { memberId: org.memberId, role: 'admin' }),
    ).rejects.toMatchObject(refused);
    await expect(removeMember(actor, { memberId: org.memberId })).rejects.toMatchObject(refused);

    // If there is none any more, the owners can sign in, and only they.
    await withTenant(tenantOf(org), (tx) =>
      tx
        .update(schema.ssoConnections)
        .set({ breakGlassUserId: null })
        .where(eq(schema.ssoConnections.orgId, org.orgId)),
    );
    await signInWithPasskey(second.passkey);
    expect(await sessionsOf(org, second.userId)).toEqual(['passkey']);
    await expect(signInWithPasskey(member.passkey)).rejects.toMatchObject(REFUSED);

    // Choosing one again closes it for the others.
    await enforce(org, org.userId);
    expect(await sessionsOf(org, second.userId)).toEqual([]);
    await expect(signInWithPasskey(second.passkey)).rejects.toMatchObject(REFUSED);
    await changeMemberRole(actor, { memberId: member.memberId, role: 'viewer' });
  });
});
