// First-run set-up (FR-01, ADR 0004) as a real install runs it: one organisation, real Postgres.
// The token stays in the server's settings after set-up, so the action itself must refuse it then.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { closeDatabase, needsSetUp } from '@weir/core';
import { AUTH_COPY } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Each call comes from its own address, so the per-address limit does not interfere.
const network = vi.hoisted(() => ({ calls: 0 }));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${url}`), { digest: 'NEXT_REDIRECT' });
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => {
    network.calls += 1;
    return new Headers({ 'x-forwarded-for': `10.1.2.${network.calls}` });
  },
}));

const TOKEN = 'a'.repeat(64);
const dbPackage = fileURLToPath(new URL('../../../../packages/db/', import.meta.url));

const input = (email: string, organisationName: string) => ({
  name: 'Sam Example',
  email,
  password: 'correct horse battery staple',
  organisationName,
});

let pg: TestPostgres;
let setUp: typeof import('./set-up').setUpInstallAction;

async function organisations(): Promise<number> {
  return Number((await pg.psql('select count(*) from organisations')).trim());
}

describe('setUpInstallAction', () => {
  beforeAll(async () => {
    pg = await startPostgres({
      migrate: async (ownerUrl) => {
        await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'], {
          cwd: dbPackage,
          env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
        });
      },
    });
  });

  beforeEach(async () => {
    vi.stubEnv('DATABASE_URL', pg.appUrl);
    vi.stubEnv('WEIR_ORGANISATIONS', 'one');
    vi.stubEnv('WEIR_SETUP_TOKEN', TOKEN);
    vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:3000');
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-secret-0123456789abcdef0123456789');
    vi.stubEnv('SMTP_URL', '');
    vi.stubEnv('HIBP_ENABLED', 'false');
    ({ setUpInstallAction: setUp } = await import('./set-up'));
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('creates nothing without the right token', async () => {
    for (const token of [undefined, '', TOKEN.slice(1), { length: 64 }]) {
      await expect(setUp(token, input('a@acme.example', 'Acme'))).resolves.toEqual({
        ok: false,
        formError: AUTH_COPY.setUpLinkInvalid,
      });
    }
    vi.stubEnv('WEIR_SETUP_TOKEN', '');
    await expect(setUp('', input('a@acme.example', 'Acme'))).resolves.toMatchObject({ ok: false });
    expect(await organisations()).toBe(0);
    expect(await needsSetUp()).toBe(true);
  });

  it('reports invalid fields', async () => {
    const result = await setUp(TOKEN, input('nope', ''));
    expect(Object.keys(result.fieldErrors ?? {}).sort()).toEqual(['email', 'organisationName']);
    expect(await organisations()).toBe(0);
  });

  it('creates one organisation when two people finish together, and signs the winner in', async () => {
    const results = await Promise.allSettled([
      setUp(TOKEN, input('one@acme.example', 'One')),
      setUp(TOKEN, input('two@acme.example', 'Two')),
    ]);
    const redirected = results.filter((result) => result.status === 'rejected');
    expect(redirected.map((result) => String(result.reason))).toEqual(['Error: NEXT_REDIRECT /']);
    expect(results.filter((result) => result.status === 'fulfilled')).toEqual([
      { status: 'fulfilled', value: { ok: false, formError: AUTH_COPY.setUpDone } },
    ]);
    expect(await organisations()).toBe(1);
    expect((await pg.psql('select count(*) from sessions')).trim()).toBe('1');
    expect((await pg.psql('select email_verified from users')).trim()).toBe('t');
  });

  it('refuses the same token for good once the organisation exists', async () => {
    await expect(setUp(TOKEN, input('three@acme.example', 'Three'))).resolves.toEqual({
      ok: false,
      formError: AUTH_COPY.setUpDone,
    });
    expect(await organisations()).toBe(1);
    expect(await needsSetUp()).toBe(false);
  });
});
