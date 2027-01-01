// SAML SSO end to end against a real IdP (T7.3, FR-12, D-03, D-37, D-38, D-158): Keycloak in
// Testcontainers stands in for Entra ID. Settings (metadata, domains, enable, enforce), sign-in
// with JIT provisioning, the Better Auth session, replay and domain checks, and "Enforce SSO" on
// password sign-in with the break-glass Owner.

import { createAuth, samlRequestCache } from '@weir/auth';
import {
  closeDatabase,
  configureDatabase,
  newId,
  type OrgId,
  runMigrations,
  schema,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { startPostgres, startSamlIdp, type TestPostgres, type TestSamlIdp } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signUpOwner } from '../identity/sign-up';
import { userActor } from '../identity/tenancy';
import { serviceProvider } from './saml';
import {
  addSsoDomain,
  completeSsoSignIn,
  getSsoSettings,
  type SsoActor,
  SsoSignInFailed,
  saveSsoConnection,
  startSsoSignIn,
  updateSsoAccess,
  verifySsoDomain,
} from './sso';

const BASE_URL = 'http://localhost:3000';
const SECRET = 'test-secret-test-secret-test-secret-1234';
const PASSWORD = 'correct horse battery staple';
const IDP_PASSWORD = 'Idp-password-1';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

describe('SAML SSO against Keycloak', () => {
  let pg: TestPostgres;
  let idp: TestSamlIdp;
  let identity: ReturnType<typeof createAuth>;
  let cache: ReturnType<typeof samlRequestCache>;
  let orgId: OrgId;
  let ownerId: UserId;
  let workspaceId: WorkspaceId;
  let admin: SsoActor;
  let metadataXml: string;
  let txt: Record<string, string[]> = {};
  const resolveTxt = async (domain: string) => (txt[domain] ?? []).map((r) => [r]);

  async function signUp(email: string): Promise<{ orgId: OrgId; userId: UserId; ws: WorkspaceId }> {
    const ctx = await identity.auth.$context;
    const result = await signUpOwner(
      { name: 'Owner Person', email, password: PASSWORD, organisationName: 'Acme' },
      { hashPassword: (p) => ctx.password.hash(p) },
    );
    if (result.kind !== 'created') throw new Error('sign-up failed');
    await withTenant(
      { orgId: result.orgId, workspaceIds: [], actor: userActor(result.userId, 'Owner') },
      (tx) =>
        tx
          .update(schema.users)
          .set({ emailVerified: true })
          .where(eq(schema.users.id, result.userId)),
    );
    return { orgId: result.orgId, userId: result.userId, ws: result.workspaceId };
  }

  async function ledger(type: string) {
    return withTenant({ orgId, workspaceIds: [workspaceId], actor: admin.tenant.actor }, (tx) =>
      tx
        .select()
        .from(schema.ledgerEntries)
        .where(and(eq(schema.ledgerEntries.orgId, orgId), eq(schema.ledgerEntries.type, type))),
    );
  }

  async function idpResponse(email: string, next = '/after') {
    const started = await startSsoSignIn({ email }, next, { baseUrl: BASE_URL, cache });
    if (started.kind !== 'redirect') throw new Error('not configured');
    const username = email.split('@')[0] as string;
    return idp.signIn(started.url, username, IDP_PASSWORD);
  }

  beforeAll(async () => {
    [pg, idp] = await Promise.all([startPostgres({ migrate: runMigrations }), startSamlIdp()]);
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    identity = createAuth({
      baseUrl: BASE_URL,
      secret: SECRET,
      sendEmail: async () => {},
      logger: silent,
      breachCheck: false,
    });
    cache = samlRequestCache((await identity.auth.$context).internalAdapter);
    const owner = await signUp('owner@acme.test');
    orgId = owner.orgId;
    ownerId = owner.userId;
    workspaceId = owner.ws;
    admin = {
      tenant: {
        orgId,
        workspaceIds: [workspaceId],
        userId: ownerId,
        actor: userActor(ownerId, 'Owner'),
      },
      role: 'owner',
    };
    const sp = serviceProvider(BASE_URL, orgId);
    const realm = await idp.addRealm({
      realm: 'acme',
      spEntityId: sp.entityId,
      acsUrl: sp.acsUrl,
      users: [
        {
          username: 'ada',
          email: 'ada@acme.test',
          firstName: 'Ada',
          lastName: 'Lovelace',
          password: IDP_PASSWORD,
        },
        {
          username: 'bob',
          email: 'bob@acme.test',
          firstName: 'Bob',
          lastName: 'Builder',
          password: IDP_PASSWORD,
        },
        {
          username: 'eve',
          email: 'eve@elsewhere.test',
          firstName: 'Eve',
          lastName: 'Example',
          password: IDP_PASSWORD,
        },
      ],
    });
    metadataXml = realm.metadataXml;
  }, 600_000);

  afterAll(async () => {
    await closeDatabase();
    await Promise.all([pg?.stop(), idp?.stop()]);
  });

  it('saves the IdP from metadata and records sso.updated without certificates', async () => {
    await expect(saveSsoConnection({ ...admin, role: 'viewer' }, {})).rejects.toMatchObject({
      code: 'forbidden',
    });

    const saved = await saveSsoConnection(admin, {
      source: 'xml',
      metadataXml,
      attributeMap: {
        email: 'email',
        firstName: 'firstName',
        lastName: 'lastName',
        displayName: '',
      },
      jitEnabled: true,
      jitDefaultRole: 'approver',
    });
    expect(saved.changed).toContain('idp');
    const settings = await getSsoSettings(admin, BASE_URL);
    expect(settings.connection?.idpEntityId).toBe(`${idp.baseUrl}/realms/acme`);
    expect(settings.connection?.certificates[0]?.fingerprint).toMatch(
      /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/,
    );
    expect(settings.sp.acsUrl).toBe(`${BASE_URL}/sso/saml/${orgId}/acs`);

    const [entry] = await ledger('sso.updated');
    expect(entry?.summary).toBe('Single sign-on identity provider added');
    expect(JSON.stringify(entry?.payload)).not.toContain('BEGIN CERTIFICATE');

    // Saving the same values again writes nothing.
    const again = await saveSsoConnection(admin, {
      source: 'xml',
      metadataXml,
      attributeMap: {
        email: 'email',
        firstName: 'firstName',
        lastName: 'lastName',
        displayName: '',
      },
      jitEnabled: true,
      jitDefaultRole: 'approver',
    });
    expect(again.changed).toEqual([]);
  });

  it('needs a DNS-verified domain before single sign-on can be enabled', async () => {
    await expect(
      updateSsoAccess(admin, { enabled: true, enforced: false, breakGlassUserId: null }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    const added = await addSsoDomain(admin, { domain: 'Acme.TEST' });
    expect(added.domain).toBe('acme.test');
    await expect(
      verifySsoDomain(admin, { domain: 'acme.test' }, { resolveTxt }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    txt = { 'acme.test': ['v=spf1 -all', added.record] };
    const verified = await verifySsoDomain(admin, { domain: 'acme.test' }, { resolveTxt });
    expect(verified.verified).toBe(true);
    // Not enabled yet: discovery says nothing.
    expect(
      await startSsoSignIn({ email: 'ada@acme.test' }, '/', { baseUrl: BASE_URL, cache }),
    ).toEqual({
      kind: 'not-configured',
    });
    await updateSsoAccess(admin, { enabled: true, enforced: false, breakGlassUserId: null });
    expect((await getSsoSettings(admin, BASE_URL)).enabled).toBe(true);
  });

  it('signs a new person in through the IdP, provisions them just in time and creates an SSO session', async () => {
    const form = await idpResponse('ada@acme.test', '/acme/ws/runs');
    expect(form.action).toBe(serviceProvider(BASE_URL, orgId).acsUrl);
    const result = await completeSsoSignIn(orgId, form, { baseUrl: BASE_URL, cache });
    expect(result).toMatchObject({ kind: 'signed-in', joined: true, next: '/acme/ws/runs' });
    if (result.kind !== 'signed-in') return;

    const [member] = await withTenant(admin.tenant, (tx) =>
      tx
        .select({ role: schema.members.role, status: schema.members.status })
        .from(schema.members)
        .where(eq(schema.members.userId, result.userId)),
    );
    expect(member).toEqual({ role: 'approver', status: 'active' });
    const [joined] = await ledger('member.joined');
    expect(joined?.summary).toBe('Member joined through single sign-on as Approver');
    expect(joined?.actor).toEqual({ kind: 'system', id: 'sso', label: 'SSO' });

    const { headers } = await identity.auth.api.createSsoSession({
      body: { userId: result.userId },
      returnHeaders: true,
    });
    const cookie = headers.get('set-cookie') ?? '';
    expect(cookie).toContain('weir.session_token=');
    const session = await identity.auth.api.getSession({
      headers: new Headers({ cookie: cookie.split(';')[0] as string }),
    });
    expect(session?.user.email).toBe('ada@acme.test');
    expect((session?.session as { authMethod?: string } | undefined)?.authMethod).toBe('sso');

    // The same response cannot be used twice (InResponseTo is consumed).
    await expect(
      completeSsoSignIn(orgId, form, { baseUrl: BASE_URL, cache }),
    ).rejects.toBeInstanceOf(SsoSignInFailed);
    // Signing in again finds the existing member.
    const second = await completeSsoSignIn(orgId, await idpResponse('ada@acme.test'), {
      baseUrl: BASE_URL,
      cache,
    });
    expect(second).toMatchObject({ kind: 'signed-in', joined: false });
  });

  it('refuses tampered responses, other domains and newcomers when JIT is off', async () => {
    const form = await idpResponse('bob@acme.test');
    const xml = Buffer.from(form.SAMLResponse, 'base64').toString('utf8');
    const tampered = Buffer.from(xml.replace('bob@acme.test', 'owner@acme.test')).toString(
      'base64',
    );
    await expect(
      completeSsoSignIn(orgId, { ...form, SAMLResponse: tampered }, { baseUrl: BASE_URL, cache }),
    ).rejects.toMatchObject({ reason: 'invalid_response' });

    // eve's IdP account is on a domain the organisation has not verified: discovery cannot start
    // it, so start with a verified address and sign in as eve at the IdP.
    const started = await startSsoSignIn({ email: 'x@acme.test' }, '/', {
      baseUrl: BASE_URL,
      cache,
    });
    if (started.kind !== 'redirect') throw new Error('not configured');
    const eve = await idp.signIn(started.url, 'eve', IDP_PASSWORD);
    await expect(completeSsoSignIn(orgId, eve, { baseUrl: BASE_URL, cache })).rejects.toMatchObject(
      {
        reason: 'domain_mismatch',
      },
    );

    await saveSsoConnection(admin, {
      source: 'xml',
      metadataXml,
      attributeMap: {
        email: 'email',
        firstName: 'firstName',
        lastName: 'lastName',
        displayName: '',
      },
      jitEnabled: false,
      jitDefaultRole: 'approver',
    });
    const bob = await completeSsoSignIn(orgId, await idpResponse('bob@acme.test'), {
      baseUrl: BASE_URL,
      cache,
    });
    expect(bob).toEqual({ kind: 'no-access' });
  });

  it('revokes what an unverified account had before the IdP proves its address (D-168)', async () => {
    await saveSsoConnection(admin, {
      source: 'xml',
      metadataXml,
      attributeMap: {
        email: 'email',
        firstName: 'firstName',
        lastName: 'lastName',
        displayName: '',
      },
      jitEnabled: true,
      jitDefaultRole: 'approver',
    });
    // Someone registered bob@acme.test without proving the address, set a password, a passkey
    // and an authenticator, and is signed in.
    const userId = newId('usr');
    await withTenant(admin.tenant, async (tx) => {
      await tx.insert(schema.users).values({
        id: userId,
        name: 'Not Bob',
        email: 'bob@acme.test',
        emailVerified: false,
        twoFactorEnabled: true,
      });
      await tx.insert(schema.accounts).values({
        id: `acc-${userId}`,
        userId,
        accountId: userId,
        providerId: 'credential',
        password: 'hash',
      });
      await tx.insert(schema.passkeys).values({
        id: `pk-${userId}`,
        publicKey: 'key',
        userId,
        credentialID: `cred-${userId}`,
        deviceType: 'singleDevice',
      });
      await tx
        .insert(schema.twoFactors)
        .values({ id: `tf-${userId}`, userId, secret: 's', backupCodes: 'c' });
      await tx.insert(schema.sessions).values({
        id: `ses-${userId}`,
        userId,
        token: `tok-${userId}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
    });

    const result = await completeSsoSignIn(orgId, await idpResponse('bob@acme.test'), {
      baseUrl: BASE_URL,
      cache,
    });
    expect(result).toMatchObject({ kind: 'signed-in', joined: true, userId });

    const left = await withTenant(admin.tenant, async (tx) => ({
      user: await tx
        .select({ verified: schema.users.emailVerified, tf: schema.users.twoFactorEnabled })
        .from(schema.users)
        .where(eq(schema.users.id, userId)),
      accounts: await tx.select().from(schema.accounts).where(eq(schema.accounts.userId, userId)),
      passkeys: await tx.select().from(schema.passkeys).where(eq(schema.passkeys.userId, userId)),
      twoFactors: await tx
        .select()
        .from(schema.twoFactors)
        .where(eq(schema.twoFactors.userId, userId)),
      sessions: await tx.select().from(schema.sessions).where(eq(schema.sessions.userId, userId)),
    }));
    expect(left).toEqual({
      user: [{ verified: true, tf: false }],
      accounts: [],
      passkeys: [],
      twoFactors: [],
      sessions: [],
    });
  });

  it('enforces SSO for password sign-in except for the break-glass owner', async () => {
    const ctx = await identity.auth.$context;
    // A person on the domain who also has a password.
    const userId = newId('usr');
    await withTenant(admin.tenant, async (tx) => {
      await tx
        .insert(schema.users)
        .values({ id: userId, name: 'Dee', email: 'dee@acme.test', emailVerified: true });
      await tx.insert(schema.accounts).values({
        id: `acc-${userId}`,
        userId,
        accountId: userId,
        providerId: 'credential',
        password: await ctx.password.hash(PASSWORD),
      });
    });

    const signIn = (email: string) =>
      identity.auth.api.signInEmail({
        body: { email, password: PASSWORD },
        headers: new Headers({ 'x-forwarded-for': '198.51.100.7' }),
        asResponse: true,
      });
    expect((await signIn('dee@acme.test')).status).toBe(200);

    await expect(
      updateSsoAccess(admin, { enabled: true, enforced: true, breakGlassUserId: ownerId }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(
      updateSsoAccess(admin, {
        enabled: true,
        enforced: true,
        breakGlassUserId: userId,
        confirmEnforce: true,
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    // The break-glass owner needs two-factor (enforce-sso.int.test.ts).
    await withTenant(admin.tenant, (tx) =>
      tx.insert(schema.passkeys).values({
        id: `pk-${ownerId}`,
        publicKey: 'key',
        userId: ownerId,
        credentialID: `cred-${ownerId}`,
        deviceType: 'singleDevice',
      }),
    );
    await updateSsoAccess(admin, {
      enabled: true,
      enforced: true,
      breakGlassUserId: ownerId,
      confirmEnforce: true,
    });

    // Before-hooks throw even with asResponse; over HTTP the handler answers 403.
    const refused = { statusCode: 403, body: { code: 'SSO_REQUIRED' } };
    await expect(signIn('dee@acme.test')).rejects.toMatchObject(refused);
    // Unknown addresses on the domain get the same answer (no account enumeration).
    await expect(signIn('nobody@acme.test')).rejects.toMatchObject(refused);
    expect((await signIn('owner@acme.test')).status).toBe(200);

    const entries = await ledger('sso.updated');
    expect(entries.map((e) => e.summary)).toContain('Single sign-on enforced');

    // Turning SSO off lifts enforcement.
    await updateSsoAccess(admin, { enabled: false, enforced: false, breakGlassUserId: null });
    expect((await signIn('dee@acme.test')).status).toBe(200);
  });
});
