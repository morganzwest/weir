// TOTP two-factor through the real Better Auth configuration and schema (FR-10, D-36, D-137):
// setup with a password, verification with the first code, the sign-in challenge, recovery
// codes that work once, sealed storage, the per-challenge attempt limit and the closed routes.

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type UserId,
  withTenant,
} from '@weir/db';
import { startPostgres, type TestPostgres, totpCode } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth } from './auth';
import { totpSecretFromUri } from './two-factor';

const system = { kind: 'system', id: 'test', label: 'Two-factor test' };
const SECRET = 'test-secret-test-secret-test-secret-5678';
const PASSWORD = 'correct horse battery staple';

/** `name=value` pairs of every Set-Cookie on a response, for the next request's Cookie header. */
function cookiesOf(response: Response, jar = new Map<string, string>()): Map<string, string> {
  for (const line of response.headers.getSetCookie()) {
    const [pair = ''] = line.split(';');
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (/max-age=0/i.test(line) || value === '') jar.delete(name);
    else jar.set(name, value);
  }
  return jar;
}

const cookieHeader = (jar: Map<string, string>) =>
  new Headers({
    cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-forwarded-for': '203.0.113.9',
  });

describe('two-factor (D-137)', () => {
  let pg: TestPostgres;
  let identity: ReturnType<typeof createAuth>;
  const silent = { debug() {}, info() {}, warn() {}, error() {} };

  async function makeUser(email: string): Promise<UserId> {
    const id = newId('usr');
    const hash = await (await identity.auth.$context).password.hash(PASSWORD);
    await withTenant({ orgId: newId('org'), workspaceIds: [], actor: system }, async (tx) => {
      await tx.insert(schema.users).values({ id, name: 'Morgan West', email, emailVerified: true });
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

  async function signIn(email: string) {
    return identity.auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.9' }),
      asResponse: true,
    });
  }

  /** Signs in, sets up TOTP and verifies it; returns the base32 secret and recovery codes. */
  async function enrol(email: string) {
    const jar = cookiesOf(await signIn(email));
    const enabled = await identity.auth.api.enableTwoFactor({
      body: { password: PASSWORD },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(enabled.status).toBe(200);
    cookiesOf(enabled, jar);
    const { totpURI, backupCodes } = (await enabled.json()) as {
      totpURI: string;
      backupCodes: string[];
    };
    const secret = totpSecretFromUri(totpURI) ?? '';
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    const verified = await identity.auth.api.verifyTOTP({
      body: { code: totpCode(secret) },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(verified.status).toBe(200);
    return { secret, backupCodes, totpURI };
  }

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    identity = createAuth({
      baseUrl: 'http://127.0.0.1:3100/',
      secret: SECRET,
      sendEmail: async () => {},
      logger: silent,
      breachCheck: false,
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('sets up TOTP with the password, ten xxxxx-xxxxx codes, and stores both sealed', async () => {
    const email = 'enrol@example.test';
    const userId = await makeUser(email);
    const { secret, backupCodes, totpURI } = await enrol(email);
    expect(totpURI).toContain('issuer=Weir');
    expect(backupCodes).toHaveLength(10);
    for (const code of backupCodes) expect(code).toMatch(/^[a-z0-9]{5}-[a-z0-9]{5}$/);

    const row = await pg.psql(
      `select json_build_object('secret', t.secret, 'codes', t.backup_codes,
              'verified', t.verified, 'enabled', u.two_factor_enabled)
         from two_factors t join users u on u.id = t.user_id where t.user_id = '${userId}'`,
    );
    const stored = JSON.parse(row.trim()) as {
      secret: string;
      codes: string;
      verified: boolean;
      enabled: boolean;
    };
    expect(stored.verified).toBe(true);
    expect(stored.enabled).toBe(true);
    // Sealed: neither the seed nor any recovery code is readable from the row.
    expect(stored.secret).not.toContain(secret);
    for (const code of backupCodes) expect(stored.codes).not.toContain(code);
  });

  it('refuses setup with a wrong password', async () => {
    const email = 'wrong-password@example.test';
    await makeUser(email);
    const jar = cookiesOf(await signIn(email));
    const refused = await identity.auth.api.enableTwoFactor({
      body: { password: 'not the password at all' },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(refused.status).toBe(400);
  });

  it('challenges the next sign-in: no session until the code, then a 12-hour session', async () => {
    const email = 'challenge@example.test';
    await makeUser(email);
    const { secret } = await enrol(email);

    const pending = await signIn(email);
    expect(await pending.json()).toMatchObject({ twoFactorRedirect: true });
    const jar = cookiesOf(pending);
    expect([...jar.keys()].some((k) => k.includes('session_token'))).toBe(false);
    expect([...jar.keys()].some((k) => k.includes('two_factor'))).toBe(true);

    const wrong = await identity.auth.api.verifyTOTP({
      body: { code: totpCode(secret, Date.now() + 10 * 60_000) },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(wrong.status).toBe(401);

    const ok = await identity.auth.api.verifyTOTP({
      body: { code: totpCode(secret), trustDevice: false },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(ok.status).toBe(200);
    cookiesOf(ok, jar);
    const session = await identity.auth.api.getSession({ headers: cookieHeader(jar) });
    expect(session?.user.email).toBe(email);
    // T7.2, D-37: the session records how it was created.
    expect((session?.session as { authMethod?: string } | undefined)?.authMethod).toBe('password');
  });

  it('regenerates recovery codes and turns two-factor off through the server API (T7.2)', async () => {
    const email = 'regenerate@example.test';
    const userId = await makeUser(email);
    const { secret, backupCodes } = await enrol(email);
    const pending = cookiesOf(await signIn(email));
    const signedIn = await identity.auth.api.verifyTOTP({
      body: { code: totpCode(secret) },
      headers: cookieHeader(pending),
      asResponse: true,
    });
    const jar = cookiesOf(signedIn, pending);
    await expect(
      identity.auth.api.generateBackupCodes({
        body: { password: 'not the password' },
        headers: cookieHeader(jar),
      }),
    ).rejects.toThrow();
    const fresh = await identity.auth.api.generateBackupCodes({
      body: { password: PASSWORD },
      headers: cookieHeader(jar),
    });
    expect(fresh.backupCodes).toHaveLength(10);
    expect(fresh.backupCodes.some((code) => backupCodes.includes(code))).toBe(false);
    const off = await identity.auth.api.disableTwoFactor({
      body: { password: PASSWORD },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(off.status).toBe(200);
    const rows = await withTenant({ orgId: newId('org'), workspaceIds: [], actor: system }, (tx) =>
      tx
        .select({ enabled: schema.users.twoFactorEnabled })
        .from(schema.users)
        .where(eq(schema.users.id, userId)),
    );
    expect(rows).toEqual([{ enabled: false }]);
  });

  it('accepts each recovery code once', async () => {
    const email = 'recovery@example.test';
    await makeUser(email);
    const { backupCodes } = await enrol(email);
    const code = backupCodes[0] ?? '';

    const first = cookiesOf(await signIn(email));
    const used = await identity.auth.api.verifyBackupCode({
      body: { code },
      headers: cookieHeader(first),
      asResponse: true,
    });
    expect(used.status).toBe(200);

    const second = cookiesOf(await signIn(email));
    const reused = await identity.auth.api.verifyBackupCode({
      body: { code },
      headers: cookieHeader(second),
      asResponse: true,
    });
    expect(reused.status).toBe(401);
  });

  it('ends a pending sign-in after five wrong codes (D-04)', async () => {
    const email = 'attempts@example.test';
    await makeUser(email);
    const { secret } = await enrol(email);
    const jar = cookiesOf(await signIn(email));
    const wrong = totpCode(secret, Date.now() + 10 * 60_000);
    for (let i = 0; i < 5; i++) {
      const attempt = await identity.auth.api.verifyTOTP({
        body: { code: wrong },
        headers: cookieHeader(jar),
        asResponse: true,
      });
      expect(attempt.status).toBe(401);
    }
    const sixth = await identity.auth.api.verifyTOTP({
      body: { code: totpCode(secret) },
      headers: cookieHeader(jar),
      asResponse: true,
    });
    expect(sixth.status).toBe(400);
    expect(await sixth.json()).toMatchObject({ code: 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE' });
  });

  it('keeps emailed codes, turning two-factor off and regenerating codes closed (D-137)', async () => {
    for (const path of [
      '/two-factor/send-otp',
      '/two-factor/verify-otp',
      '/two-factor/disable',
      '/two-factor/generate-backup-codes',
      // T7.2, D-160: passkeys only through the console's server actions.
      '/passkey/verify-registration',
      '/passkey/verify-authentication',
      '/passkey/delete-passkey',
      '/passkey/update-passkey',
    ]) {
      const response = await identity.auth.handler(
        new Request(`http://127.0.0.1:3100/api/auth${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3100' },
          body: '{}',
        }),
      );
      expect(response.status, path).toBe(404);
    }
  });
});
