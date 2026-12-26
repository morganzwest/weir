import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { accountFor } from './auth/credentials';
import { emptyProfile, ProfileStore } from './config/profiles';
import { Context, routeTemplate } from './context';
import { EXIT } from './errors';
import { Output } from './output';
import { Capture, fakeFetch, ME, memoryKeychain, tempDir } from './test-helpers';

const WS = 'ws_01jc3wq8m4d2tt9e6h0k7v5xyz';
const HOST = 'https://api.weir.example.test';

function makeContext(options: {
  env?: Record<string, string>;
  flagProfile?: string;
  cwd?: string;
  fetch?: typeof fetch;
  now?: Date;
  keychain?: ReturnType<typeof memoryKeychain>;
}) {
  const dir = tempDir();
  const env = { WEIR_CONFIG_DIR: dir, ...options.env };
  const stderr = new Capture();
  const out = new Output({
    stdout: new Capture(),
    stderr,
    env,
    json: false,
    quiet: false,
    verbose: true,
    noColor: true,
  });
  const stdin = new PassThrough();
  const keychain = options.keychain ?? memoryKeychain();
  const ctx = new Context({
    out,
    env,
    cwd: options.cwd ?? dir,
    terminal: { stdin, stderr: stderr as unknown as NodeJS.WritableStream, interactive: false },
    flags: {
      json: false,
      profile: options.flagProfile,
      noColor: true,
      noInput: true,
      yes: false,
      quiet: false,
      verbose: true,
    },
    signal: new AbortController().signal,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now: () => options.now ?? new Date('2026-12-13T12:00:00Z'),
    keychain: async () => keychain,
  });
  return { ctx, dir, keychain, stderr, store: new ProfileStore(dir) };
}

describe('profile precedence', () => {
  it('goes --profile, WEIR_PROFILE, weir.config.ts, current, default', async () => {
    const project = tempDir();
    writeFileSync(
      join(project, 'weir.config.ts'),
      `export default { workspace: "${WS}", profile: "fromconfig" };\n`,
    );

    const base = makeContext({ cwd: project });
    base.store.write({ current: 'current', profiles: {} });
    expect(await base.ctx.profileName()).toBe('fromconfig');

    const env = makeContext({ cwd: project, env: { WEIR_PROFILE: 'fromenv' } });
    expect(await env.ctx.profileName()).toBe('fromenv');

    const flag = makeContext({
      cwd: project,
      env: { WEIR_PROFILE: 'fromenv' },
      flagProfile: 'fromflag',
    });
    expect(await flag.ctx.profileName()).toBe('fromflag');

    const plain = makeContext({});
    expect(await plain.ctx.profileName()).toBe('default');
    plain.store.write({ current: 'work', profiles: {} });
    expect(await plain.ctx.profileName()).toBe('work');
  });

  it('lets WEIR_API_KEY win over every profile, without storing it', async () => {
    const fetch = fakeFetch({ 'GET /v1/me': () => Response.json(ME) });
    const { ctx } = makeContext({
      env: { WEIR_API_KEY: 'cdt_key', WEIR_API_URL: 'https://api.example.test' },
      flagProfile: 'x',
      fetch,
    });
    const session = await ctx.session();
    expect(session.profileName).toBeNull();
    expect(session.host).toBe('https://api.example.test');
    await session.me();
    expect(fetch.calls[0]).toMatchObject({ path: '/v1/me', authorization: 'Bearer cdt_key' });
  });

  it('says how to sign in when there is no credential', async () => {
    const { ctx } = makeContext({});
    await expect(ctx.session()).rejects.toMatchObject({
      exitCode: EXIT.notSignedIn,
      message: /weir login/,
    });
  });
});

describe('OAuth sessions', () => {
  function signedIn(accessExpiresAt: string, fetch: typeof globalThis.fetch) {
    const made = makeContext({ fetch });
    made.store.write({
      current: 'default',
      profiles: {
        default: {
          ...emptyProfile(HOST),
          workspaceId: WS,
          credential: 'oauth',
          storage: 'keychain',
          sessionExpiresAt: '2027-03-01T00:00:00Z',
        },
      },
    });
    made.keychain.entries.set(accountFor('default', HOST), {
      kind: 'oauth',
      accessToken: 'wat_cached',
      refreshToken: 'wrt_1',
      accessExpiresAt,
    });
    return made;
  }

  const oauthRoutes = () =>
    fakeFetch({
      'GET /.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: HOST,
          authorization_endpoint: 'https://app.test/oauth/authorize',
          token_endpoint: `${HOST}/oauth/token`,
        }),
      'POST /oauth/token': () =>
        Response.json({ access_token: 'wat_fresh', refresh_token: 'wrt_2', expires_in: 3600 }),
      'GET /v1/me': () => Response.json(ME),
    });

  it('uses the cached access token while it has more than a minute left', async () => {
    const fetch = oauthRoutes();
    const { ctx } = signedIn('2026-12-13T12:30:00Z', fetch);
    await (await ctx.session()).me();
    expect(fetch.calls.map((c) => c.path)).toEqual(['/v1/me']);
    expect(fetch.calls[0]?.authorization).toBe('Bearer wat_cached');
  });

  it('refreshes under the lock when the token is about to expire, and stores the rotation', async () => {
    const fetch = oauthRoutes();
    const { ctx, keychain, stderr } = signedIn('2026-12-13T12:00:30Z', fetch);
    await (await ctx.session()).me();
    expect(fetch.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /.well-known/oauth-authorization-server',
      'POST /oauth/token',
      'GET /v1/me',
    ]);
    expect(fetch.calls[2]?.authorization).toBe('Bearer wat_fresh');
    expect(keychain.entries.get(accountFor('default', HOST))).toMatchObject({
      refreshToken: 'wrt_2',
      accessToken: 'wat_fresh',
    });
    // --verbose logs the route, never the token.
    expect(stderr.text).toMatch(/GET \/v1\/me 200/);
    expect(stderr.text).not.toMatch(/wat_|wrt_/);
  });

  it('refuses a session past its 90-day limit', async () => {
    const made = makeContext({});
    made.store.write({
      current: 'default',
      profiles: {
        default: {
          ...emptyProfile(HOST),
          credential: 'oauth',
          storage: 'keychain',
          sessionExpiresAt: '2026-12-01T00:00:00Z',
        },
      },
    });
    await expect(made.ctx.session()).rejects.toThrow(/90-day limit/);
  });
});

describe('workspace check', () => {
  it('stops with exit 4 when weir.config.ts names another workspace', async () => {
    const project = tempDir();
    mkdirSync(join(project, 'weir', 'flows'), { recursive: true });
    writeFileSync(
      join(project, 'weir.config.ts'),
      'export default { workspace: "ws_01jc3wq8m4d2tt9e6h0k7v5aaa" };\n',
    );
    const fetch = fakeFetch({ 'GET /v1/me': () => Response.json(ME) });
    const { ctx } = makeContext({
      cwd: project,
      env: { WEIR_API_KEY: 'cdt_k', WEIR_API_URL: HOST },
      fetch,
    });
    const p = await ctx.project();
    if (!p) throw new Error('no project');
    await expect(ctx.assertProjectWorkspace(p, await ctx.session())).rejects.toMatchObject({
      exitCode: EXIT.notAllowed,
    });
  });
});

describe('routeTemplate', () => {
  it('replaces IDs and drops the query', () => {
    expect(
      routeTemplate(
        new URL('https://a.test/v1/runs/run_01jc3wq8m4d2tt9e6h0k7v5xyz/cancel?x=secret'),
      ),
    ).toBe('/v1/runs/{id}/cancel');
  });
});
