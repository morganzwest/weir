import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CliError, EXIT } from '../errors';
import { startListener } from './loopback';
import {
  authorizeUrl,
  discover,
  exchangeCode,
  refreshTokens,
  revokeToken,
  WEIR_CLI_CLIENT_ID,
} from './oauth';
import { createPkce, createState, sameSecret } from './pkce';

/** A GET with an explicit Host header (fetch does not allow setting it). */
function get(port: number, path: string, host = `127.0.0.1:${port}`) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    },
  );
}

describe('PKCE', () => {
  it('makes an S256 challenge of a 43-character verifier', () => {
    const { verifier, challenge } = createPkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
    expect(createState()).not.toBe(createState());
  });

  it('compares secrets', () => {
    expect(sameSecret('abc', 'abc')).toBe(true);
    expect(sameSecret('abc', 'abd')).toBe(false);
    expect(sameSecret('abc', 'abcd')).toBe(false);
  });
});

describe('loopback listener', () => {
  it('accepts one callback with the right state and closes', async () => {
    const listener = await startListener('s1');
    expect(listener.redirectUri).toBe(`http://127.0.0.1:${listener.port}/callback`);
    const res = await get(listener.port, '/callback?code=wac_x&state=s1');
    expect(res.status).toBe(200);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.body).toMatch(/Signed in/);
    await expect(listener.result).resolves.toEqual({ code: 'wac_x' });
  });

  it('refuses another Host header (DNS rebinding) and other paths', async () => {
    const listener = await startListener('s1');
    expect(
      (await get(listener.port, '/callback?code=c&state=s1', `evil.test:${listener.port}`)).status,
    ).toBe(400);
    expect((await get(listener.port, '/other')).status).toBe(404);
    listener.close();
  });

  it('rejects a mismatched state and access_denied', async () => {
    const a = await startListener('expected');
    await get(a.port, '/callback?code=c&state=other');
    await expect(a.result).rejects.toMatchObject({ exitCode: EXIT.notSignedIn });
    const b = await startListener('s');
    await get(b.port, '/callback?error=access_denied&state=s');
    await expect(b.result).rejects.toThrow(/not allowed/);
  });

  it('times out', async () => {
    const listener = await startListener('s', { timeoutMs: 20 });
    await expect(listener.result).rejects.toThrow(/timed out/);
  });
});

describe('OAuth against a fake authorisation server', () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  async function fakeServer() {
    const seen: Record<string, string>[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        if (req.url === '/.well-known/oauth-authorization-server') {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              issuer: base,
              authorization_endpoint: 'http://127.0.0.1:1/oauth/authorize',
              token_endpoint: `${base}/oauth/token`,
              revocation_endpoint: `${base}/oauth/revoke`,
            }),
          );
          return;
        }
        const form = Object.fromEntries(new URLSearchParams(body));
        seen.push(form);
        res.setHeader('content-type', 'application/json');
        if (req.url === '/oauth/revoke') {
          res.end('{}');
          return;
        }
        if (form.grant_type === 'refresh_token' && form.refresh_token === 'wrt_old') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        res.end(
          JSON.stringify({
            access_token: 'wat_new',
            refresh_token: 'wrt_new',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: 'runs:read flows:read',
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    close = () => server.close();
    return { host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  it('discovers, builds the authorise URL, exchanges, refreshes and revokes', async () => {
    const { host, seen } = await fakeServer();
    const metadata = await discover(host, fetch);
    const url = new URL(
      authorizeUrl(metadata, {
        redirectUri: 'http://127.0.0.1:5000/callback',
        challenge: 'c'.repeat(43),
        state: 'st',
        scopes: ['runs:read', 'flows:read'],
        resource: `${host}/v1/workspaces/ws_x`,
        cliVersion: '0.1.0',
        os: 'linux',
      }),
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: WEIR_CLI_CLIENT_ID,
      code_challenge_method: 'S256',
      scope: 'runs:read flows:read',
      state: 'st',
      cli_os: 'linux',
    });

    const now = new Date('2026-12-13T12:00:00Z');
    const tokens = await exchangeCode(
      metadata,
      { code: 'wac_1', verifier: 'v', redirectUri: 'http://127.0.0.1:5000/callback' },
      fetch,
      now,
    );
    expect(tokens).toEqual({
      accessToken: 'wat_new',
      refreshToken: 'wrt_new',
      accessExpiresAt: '2026-12-13T13:00:00.000Z',
      scopes: ['runs:read', 'flows:read'],
    });
    expect(seen[0]).toMatchObject({
      grant_type: 'authorization_code',
      code_verifier: 'v',
      client_id: WEIR_CLI_CLIENT_ID,
    });
    expect(seen[0]).not.toHaveProperty('client_secret');

    await expect(refreshTokens(metadata, 'wrt_live', 'default', fetch, now)).resolves.toMatchObject(
      { refreshToken: 'wrt_new' },
    );
    const ended = await refreshTokens(metadata, 'wrt_old', 'work', fetch, now).catch(
      (e: unknown) => e,
    );
    expect(ended).toBeInstanceOf(CliError);
    expect((ended as CliError).exitCode).toBe(EXIT.notSignedIn);
    expect((ended as CliError).message).toMatch(/weir login --profile work/);

    await expect(revokeToken(metadata, 'wrt_new', fetch)).resolves.toBe(true);
    expect(seen.at(-1)).toMatchObject({ token: 'wrt_new', client_id: WEIR_CLI_CLIENT_ID });
  });
});
