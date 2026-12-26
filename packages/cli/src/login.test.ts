import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { accountFor } from './auth/credentials';
import { ProfileStore } from './config/profiles';
import { main } from './main';
import { Capture, fakeFetch, ME, memoryKeychain, tempDir } from './test-helpers';

const HOST = 'https://api.weir.example.test';

describe('weir login (browser, end to end with a fake server)', () => {
  it('signs in, saves the profile and the tokens, then logs out with revocation', async () => {
    const dir = tempDir();
    const keychain = memoryKeychain();
    const forms: Record<string, string>[] = [];
    const fetch = fakeFetch({
      'GET /.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: HOST,
          authorization_endpoint: 'https://app.weir.example.test/oauth/authorize',
          token_endpoint: `${HOST}/oauth/token`,
          revocation_endpoint: `${HOST}/oauth/revoke`,
        }),
      'POST /oauth/token': ({ init }) => {
        forms.push(Object.fromEntries(new URLSearchParams(String(init.body))));
        return Response.json({ access_token: 'wat_a', refresh_token: 'wrt_a', expires_in: 3600 });
      },
      'POST /oauth/revoke': ({ init }) => {
        forms.push(Object.fromEntries(new URLSearchParams(String(init.body))));
        return Response.json({});
      },
      'GET /v1/me': () => Response.json(ME),
    });
    const stderr = new Capture() as Capture & NodeJS.WritableStream;
    const stdin = new PassThrough();
    const deps = {
      stdout: new Capture(),
      stderr,
      stdin,
      env: { WEIR_CONFIG_DIR: dir },
      cwd: dir,
      fetch,
      now: () => new Date('2026-12-13T12:00:00Z'),
      keychain: async () => keychain,
    };
    const running = main(['login', '--no-browser', '--host', HOST], deps);

    let url: URL | undefined;
    for (let i = 0; i < 100 && !url; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const match = /https:\/\/app\.weir\.example\.test\/oauth\/authorize\S+/.exec(stderr.text);
      if (match) url = new URL(match[0]);
    }
    if (!url) throw new Error(`no authorise URL in: ${stderr.text}`);
    const redirect = url.searchParams.get('redirect_uri') as string;
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const callback = await globalThis.fetch(
      `${redirect}?code=wac_1&state=${url.searchParams.get('state')}`,
    );
    expect(callback.status).toBe(200);

    expect(await running).toBe(0);
    expect(stderr.text).toMatch(/Signed in/);
    expect(stderr.text).toMatch(/Acme Stays \/ Operations/);
    expect(forms[0]).toMatchObject({
      grant_type: 'authorization_code',
      code: 'wac_1',
      redirect_uri: redirect,
    });
    expect(keychain.entries.get(accountFor('default', HOST))).toMatchObject({
      kind: 'oauth',
      refreshToken: 'wrt_a',
    });
    const config = new ProfileStore(dir).read();
    expect(config.current).toBe('default');
    expect(config.profiles.default).toMatchObject({
      credential: 'oauth',
      storage: 'keychain',
      workspaceId: ME.workspace.id,
      sessionExpiresAt: ME.credential.sessionExpiresAt,
    });
    // Nothing secret in the config file.
    expect(JSON.stringify(config)).not.toMatch(/wat_|wrt_/);

    const logout = await main(['logout'], { ...deps, stdin: new PassThrough() });
    expect(logout).toBe(0);
    expect(forms.at(-1)).toMatchObject({ token: 'wrt_a' });
    expect(keychain.entries.size).toBe(0);
    expect(new ProfileStore(dir).read().profiles.default?.credential).toBeNull();
  });
});
