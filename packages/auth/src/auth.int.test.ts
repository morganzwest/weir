// Better Auth configuration against the real schema and roles: schema check, verification gate,
// session length, sign-in lockout and single-use password reset (FR-10, FR-15, FR-16, D-03, D-04).

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type UserId,
  withTenant,
} from '@weir/db';
import { peekThrottle } from '@weir/db/auth';
import { AUTH_COPY } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth, SESSION_TTL_SECONDS } from './auth';
import type { EmailMessage } from './email';
import { AUTH_LIMITS, type LimitName, throttleKey } from './throttle';

const system = { kind: 'system', id: 'test', label: 'Auth test' };
const SECRET = 'test-secret-test-secret-test-secret-1234';
const PASSWORD = 'correct horse battery staple';

describe('Better Auth configuration', () => {
  let pg: TestPostgres;
  const outbox: EmailMessage[] = [];
  let identity: ReturnType<typeof createAuth>;
  const silent = { debug() {}, info() {}, warn() {}, error() {} };

  /** Creates a user and credential the way @weir/core's sign-up does. */
  async function makeUser(email: string, verified = false): Promise<UserId> {
    const id = newId('usr');
    const hash = await (await identity.auth.$context).password.hash(PASSWORD);
    await withTenant({ orgId: newId('org'), workspaceIds: [], actor: system }, async (tx) => {
      await tx
        .insert(schema.users)
        .values({ id, name: 'Morgan West', email, emailVerified: verified });
      await tx.insert(schema.accounts).values({
        id: `acc-${id}`,
        userId: id,
        accountId: id,
        providerId: 'credential',
        password: hash,
      });
    });
    return id;
  }

  const headers = (ip: string) => new Headers({ 'x-forwarded-for': ip });

  async function signIn(email: string, password: string, ip = '203.0.113.1') {
    return identity.auth.api.signInEmail({
      body: { email, password },
      headers: headers(ip),
      asResponse: true,
    });
  }

  /** The stored count of a sign-in counter in its current window. */
  const counter = (name: LimitName, ...subject: string[]) =>
    peekThrottle(throttleKey(SECRET, name, subject), AUTH_LIMITS[name].windowSeconds);

  const linkIn = (message: EmailMessage | undefined) => {
    const match = message?.text.match(/https?:\/\/\S+/);
    if (!match) throw new Error('No link in the email.');
    return new URL(match[0]);
  };

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    identity = createAuth({
      baseUrl: 'http://127.0.0.1:3100/',
      secret: SECRET,
      sendEmail: async (message) => {
        outbox.push(message);
      },
      logger: silent,
      breachCheck: false,
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('passes the Better Auth schema check and answers an unknown account with 401', async () => {
    // The Drizzle adapter validates the schema (every model, including the organization
    // plugin's) before the first query and throws on a mismatch.
    const response = await signIn('nobody@example.test', PASSWORD);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'INVALID_EMAIL_OR_PASSWORD' });
  });

  it('refuses sign-in until the email is verified, then allows it (D-03)', async () => {
    const email = 'verify-me@example.test';
    await makeUser(email);
    const blocked = await signIn(email, PASSWORD);
    expect(blocked.status).toBe(403);

    await identity.auth.api.sendVerificationEmail({ body: { email }, headers: headers('1.1.1.1') });
    const link = linkIn(outbox.at(-1));
    expect(link.origin + link.pathname).toBe('http://127.0.0.1:3100/verify-email');
    expect(outbox.at(-1)?.to).toBe(email);

    await identity.auth.api.verifyEmail({ query: { token: link.searchParams.get('token') ?? '' } });
    const allowed = await signIn(email, PASSWORD);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('set-cookie')).toContain('weir.session_token=');
  });

  it('issues 12-hour sessions with TypeID users (FR-15)', async () => {
    const email = 'session@example.test';
    const userId = await makeUser(email, true);
    const before = Date.now();
    const result = await identity.auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: headers('203.0.113.7'),
    });
    const after = Date.now();
    expect(result.user.id).toBe(userId);
    const [session] = await withTenant(
      { orgId: newId('org'), workspaceIds: [], actor: system },
      (tx) => tx.select().from(schema.sessions).where(eq(schema.sessions.userId, userId)),
    );
    // Measured against both ends of the sign-in: hashing the password can take over a second on
    // a shared CI runner.
    const expiresAt = session?.expiresAt.getTime() ?? 0;
    expect(expiresAt - before).toBeGreaterThan((SESSION_TTL_SECONDS - 60) * 1000);
    expect(expiresAt - after).toBeLessThanOrEqual(SESSION_TTL_SECONDS * 1000 + 1000);
  });

  it('locks an email and IP after five failures without blocking other IPs (D-04)', async () => {
    const email = 'lockout@example.test';
    await makeUser(email, true);
    for (let i = 0; i < 5; i++) {
      expect((await signIn(email, 'wrong password!!', '198.51.100.1')).status).toBe(401);
    }
    // Before-hooks throw even with asResponse; over HTTP the handler turns this into a 429.
    await expect(signIn(email, PASSWORD, '198.51.100.1')).rejects.toMatchObject({
      statusCode: 429,
      body: { message: AUTH_COPY.tooManyAttempts },
    });
    // Same account from another network still works, and success clears that counter.
    expect((await signIn(email, PASSWORD, '198.51.100.2')).status).toBe(200);
  });

  it('holds the lockout under concurrent wrong passwords (D-04, D-94)', async () => {
    const email = 'parallel@example.test';
    const ip = '198.51.100.20';
    await makeUser(email, true);
    // Every attempt is in flight before any password hash finishes.
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => signIn(email, 'wrong password!!', ip)),
    );
    const statuses = results.map((r) =>
      r.status === 'fulfilled' ? r.value.status : (r.reason as { statusCode?: number }).statusCode,
    );
    expect(statuses.filter((s) => s === 401)).toHaveLength(AUTH_LIMITS.signInEmailIp.max);
    expect(statuses.filter((s) => s === 429)).toHaveLength(12 - AUTH_LIMITS.signInEmailIp.max);
    // Refused attempts are not failures: the counters hold exactly the five that were checked.
    expect(await counter('signInEmailIp', email, ip)).toBe(AUTH_LIMITS.signInEmailIp.max);
    expect(await counter('signInIp', ip)).toBe(AUTH_LIMITS.signInEmailIp.max);
  });

  it('gives back the IP reservation of a sign-in that is not a wrong password (D-83, D-94)', async () => {
    const email = 'reserve@example.test';
    const ip = '198.51.100.30';
    await makeUser(email, true);
    expect((await signIn(email, 'wrong password!!', ip)).status).toBe(401);
    expect(await counter('signInIp', ip)).toBe(1);
    expect((await signIn(email, PASSWORD, ip)).status).toBe(200);
    expect(await counter('signInEmailIp', email, ip)).toBe(0);
    expect(await counter('signInIp', ip)).toBe(1);
    // An unverified account answers 403 after the password check; that is not a failure either.
    const unverified = 'reserve-unverified@example.test';
    await makeUser(unverified);
    expect((await signIn(unverified, PASSWORD, ip)).status).toBe(403);
    expect(await counter('signInEmailIp', unverified, ip)).toBe(0);
    expect(await counter('signInIp', ip)).toBe(1);
  });

  it('sends a 30-minute, single-use reset link and revokes sessions (FR-16)', async () => {
    const email = 'reset@example.test';
    const userId = await makeUser(email, true);
    await identity.auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: headers('203.0.113.9'),
    });

    const before = outbox.length;
    await identity.auth.api.requestPasswordReset({
      body: { email, redirectTo: '/reset-password' },
      headers: headers('203.0.113.9'),
    });
    // Unknown addresses get the same answer and no email.
    await identity.auth.api.requestPasswordReset({
      body: { email: 'ghost@example.test', redirectTo: '/reset-password' },
      headers: headers('203.0.113.9'),
    });
    expect(outbox.length).toBe(before + 1);
    const link = linkIn(outbox.at(-1));
    expect(link.pathname).toBe('/reset-password');
    const token = link.searchParams.get('token') ?? '';

    // The token is stored hashed, never as sent.
    const rows = await withTenant({ orgId: newId('org'), workspaceIds: [], actor: system }, (tx) =>
      tx.select().from(schema.verifications),
    );
    expect(rows.some((r) => r.identifier.includes(token))).toBe(false);
    const resetRow = rows.find((r) => r.value === userId);
    const lifetime = (resetRow?.expiresAt.getTime() ?? 0) - Date.now();
    expect(lifetime).toBeGreaterThan(29 * 60 * 1000);
    expect(lifetime).toBeLessThanOrEqual(30 * 60 * 1000);

    await expect(
      identity.auth.api.resetPassword({ body: { token, newPassword: 'short' } }),
    ).rejects.toMatchObject({ body: { message: AUTH_COPY.passwordTooShort } });
    await expect(
      identity.auth.api.resetPassword({ body: { token, newPassword: email } }),
    ).rejects.toMatchObject({ body: { message: AUTH_COPY.passwordIsEmail } });

    const newPassword = 'a brand new passphrase';
    await identity.auth.api.resetPassword({ body: { token, newPassword } });
    await expect(
      identity.auth.api.resetPassword({ body: { token, newPassword: 'another new passphrase' } }),
    ).rejects.toMatchObject({ statusCode: 400 });

    const sessions = await withTenant(
      { orgId: newId('org'), workspaceIds: [], actor: system },
      (tx) => tx.select().from(schema.sessions).where(eq(schema.sessions.userId, userId)),
    );
    expect(sessions).toEqual([]);
    expect(outbox.at(-1)?.subject).toBe('Your Weir password was changed');
    expect((await signIn(email, newPassword, '203.0.113.10')).status).toBe(200);
  });

  it('limits verification emails to five an hour per address (D-03)', async () => {
    const email = 'resend@example.test';
    await makeUser(email);
    for (let i = 0; i < 5; i++) {
      await identity.auth.api.sendVerificationEmail({ body: { email } });
    }
    await expect(
      identity.auth.api.sendVerificationEmail({ body: { email } }),
    ).rejects.toMatchObject({ statusCode: 429 });
  });

  it('keeps sign-up and the organization plugin routes closed over HTTP (D-81)', async () => {
    for (const path of ['/sign-up/email', '/organization/list', '/organization/create']) {
      const response = await identity.auth.handler(
        new Request(`http://127.0.0.1:3100/api/auth${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3100' },
          body: JSON.stringify({ email: 'x@example.test', password: PASSWORD, name: 'X' }),
        }),
      );
      expect(response.status).toBe(404);
    }
  });

  it('keeps the unguarded password and profile routes closed over HTTP (D-94)', async () => {
    const email = 'guarded@example.test';
    await makeUser(email, true);
    const signedIn = await signIn(email, PASSWORD, '203.0.113.40');
    const cookie = (signedIn.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(cookie).toContain('weir.session_token=');
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['/change-password', { currentPassword: PASSWORD, newPassword: 'password' }],
      ['/update-user', { name: 'Someone else' }],
    ];
    for (const [path, body] of attempts) {
      const response = await identity.auth.handler(
        new Request(`http://127.0.0.1:3100/api/auth${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://127.0.0.1:3100',
            cookie,
          },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(404);
    }
    // The old password still works and nothing was renamed.
    expect((await signIn(email, PASSWORD, '203.0.113.41')).status).toBe(200);
    const [user] = await withTenant(
      { orgId: newId('org'), workspaceIds: [], actor: system },
      (tx) => tx.select().from(schema.users).where(eq(schema.users.email, email)),
    );
    expect(user?.name).toBe('Morgan West');
  });
});
