import { describe, expect, it } from 'vitest';
import { type FetchLike, IntegrationHttpError } from './http';
import {
  exchangeHubspotCode,
  HubspotAuthError,
  type HubspotTokenStore,
  hubspotAuthorizeUrl,
  hubspotOAuthClientFromEnv,
  hubspotTokenBroker,
  introspectHubspotToken,
  revokeHubspotRefreshToken,
  withHubspotAccess,
} from './hubspot-oauth';

const CLIENT = { clientId: 'client-1', clientSecret: 'secret-1' };
const REF = { orgId: 'org_1', workspaceId: 'ws_1', connectionId: 'hsc_1' };
const NOW = Date.parse('2026-12-08T10:00:00.000Z');

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Seen {
  url: string;
  method: string;
  form: URLSearchParams;
  contentType: string | null;
}

function recording(answer: (seen: Seen) => Response): { fetch: FetchLike; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    const seen = {
      url,
      method: init.method ?? 'GET',
      form: new URLSearchParams(String(init.body ?? '')),
      contentType: new Headers(init.headers).get('content-type'),
    };
    calls.push(seen);
    return answer(seen);
  };
  return { fetch, calls };
}

describe('HubSpot OAuth (D-242)', () => {
  it('reads the app from the environment only when both values are set', () => {
    expect(hubspotOAuthClientFromEnv({})).toBeNull();
    expect(hubspotOAuthClientFromEnv({ WEIR_HUBSPOT_CLIENT_ID: 'a' })).toBeNull();
    expect(
      hubspotOAuthClientFromEnv({ WEIR_HUBSPOT_CLIENT_ID: ' a ', WEIR_HUBSPOT_CLIENT_SECRET: 'b' }),
    ).toEqual({ clientId: 'a', clientSecret: 'b' });
  });

  it('builds the authorize URL with required and optional scopes and the state', () => {
    const url = new URL(
      hubspotAuthorizeUrl({
        clientId: 'client-1',
        redirectUri: 'https://weir.example/api/integrations/hubspot/callback',
        state: 'state-1',
        scopes: ['oauth', 'tickets'],
        optionalScopes: ['crm.objects.contacts.write'],
      }),
    );
    expect(url.origin + url.pathname).toBe('https://app.hubspot.com/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-1',
      redirect_uri: 'https://weir.example/api/integrations/hubspot/callback',
      scope: 'oauth tickets',
      optional_scopes: 'crm.objects.contacts.write',
      state: 'state-1',
    });
  });

  it('exchanges the code with a form body and reads the token information', async () => {
    const hub = recording((seen) =>
      seen.url.endsWith('/introspect')
        ? json(200, {
            active: true,
            hub_id: 20000002,
            user_id: 900,
            hub_domain: 'app-eu1.hubspot.com',
            scopes: ['oauth', 'tickets', 'Bad Scope'],
          })
        : json(200, {
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 1800,
            token_type: 'bearer',
          }),
    );
    const tokens = await exchangeHubspotCode(
      CLIENT,
      { code: 'code-1', redirectUri: 'https://weir.example/cb' },
      { fetch: hub.fetch },
    );
    expect(tokens).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresInSeconds: 1800,
    });
    expect(hub.calls[0]).toMatchObject({
      url: 'https://api.hubapi.com/oauth/2026-03/token',
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded;charset=utf-8',
    });
    expect(Object.fromEntries(hub.calls[0]?.form ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: 'https://weir.example/cb',
      client_id: 'client-1',
      client_secret: 'secret-1',
    });
    const info = await introspectHubspotToken(CLIENT, 'access-1', { fetch: hub.fetch });
    expect(info).toEqual({
      portalId: '20000002',
      installerActorId: 'A-900',
      uiDomain: 'app-eu1.hubspot.com',
      scopes: ['oauth', 'tickets'],
    });
  });

  it('revokes a refresh token and names no token in errors', async () => {
    const hub = recording(() => json(400, { message: 'refresh-1 is unknown' }));
    const error = await revokeHubspotRefreshToken(CLIENT, 'refresh-1', { fetch: hub.fetch }).catch(
      (e: unknown) => e,
    );
    expect(hub.calls[0]?.url).toBe('https://api.hubapi.com/oauth/2026-03/token/revoke');
    expect(Object.fromEntries(hub.calls[0]?.form ?? [])).toMatchObject({
      token: 'refresh-1',
      token_type_hint: 'refresh_token',
    });
    expect(error).toBeInstanceOf(IntegrationHttpError);
    expect(String((error as Error).message)).not.toContain('refresh-1');
  });
});

/** A store in memory, with the renewal lock as a promise chain. */
function memoryStore(initial: { accessToken: string; refreshToken: string; expiresAt: number }) {
  let auth:
    | { kind: 'oauth'; accessToken: string; refreshToken: string; expiresAt: number }
    | { kind: 'private_app'; token: string }
    | null = { kind: 'oauth', ...initial };
  let lock: Promise<unknown> = Promise.resolve();
  const store: HubspotTokenStore & { set(next: typeof auth): void; get(): typeof auth } = {
    set(next) {
      auth = next;
    },
    get: () => auth,
    async load() {
      return auth;
    },
    async renew(_ref, renew) {
      const run = lock.then(async () => {
        if (auth?.kind !== 'oauth') return auth;
        const next = await renew(auth);
        if (next) auth = { kind: 'oauth', ...next };
        return auth;
      });
      lock = run.catch(() => undefined);
      return run;
    },
  };
  return store;
}

describe('HubSpot token broker (D-242)', () => {
  it('returns a fresh token as stored and renews one that is about to expire, once', async () => {
    const store = memoryStore({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: NOW + 30_000,
    });
    const hub = recording(() =>
      json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 1800 }),
    );
    const broker = hubspotTokenBroker({ store, oauth: CLIENT, now: () => NOW, fetch: hub.fetch });
    const [a, b] = await Promise.all([broker.access(REF), broker.access(REF)]);
    expect(a).toEqual({ token: 'access-2', renewable: true });
    expect(b).toEqual({ token: 'access-2', renewable: true });
    expect(hub.calls).toHaveLength(1);
    expect(Object.fromEntries(hub.calls[0]?.form ?? [])).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
    });
    // The rotated refresh token is kept; the next call needs no renewal.
    expect(store.get()).toMatchObject({ refreshToken: 'refresh-2', expiresAt: NOW + 1_800_000 });
    expect(await broker.access(REF)).toEqual({ token: 'access-2', renewable: true });
    expect(hub.calls).toHaveLength(1);
  });

  it('keeps the refresh token when HubSpot sends none and renews for background margins', async () => {
    const store = memoryStore({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: NOW + 5 * 60_000,
    });
    const hub = recording(() => json(200, { access_token: 'access-2', expires_in: 1800 }));
    const broker = hubspotTokenBroker({ store, oauth: CLIENT, now: () => NOW, fetch: hub.fetch });
    expect((await broker.access(REF)).token).toBe('access-1');
    expect((await broker.access(REF, { minValidityMs: 10 * 60_000 })).token).toBe('access-2');
    expect(store.get()).toMatchObject({ refreshToken: 'refresh-1' });
  });

  it('renews a token HubSpot refused and retries the call once', async () => {
    const store = memoryStore({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: NOW + 20 * 60_000,
    });
    const hub = recording(() =>
      json(200, { access_token: 'access-2', refresh_token: 'refresh-1', expires_in: 1800 }),
    );
    const broker = hubspotTokenBroker({ store, oauth: CLIENT, now: () => NOW, fetch: hub.fetch });
    const used: string[] = [];
    const result = await withHubspotAccess(broker, REF, async (token) => {
      used.push(token);
      if (token === 'access-1') throw new IntegrationHttpError('unauthorized', 'HubSpot 401');
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(used).toEqual(['access-1', 'access-2']);
  });

  it('does not retry private app tokens and says why a renewal failed', async () => {
    const store = memoryStore({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW - 1 });
    store.set({ kind: 'private_app', token: 'pat-1' });
    const broker = hubspotTokenBroker({ store, oauth: CLIENT, now: () => NOW });
    let calls = 0;
    await expect(
      withHubspotAccess(broker, REF, async () => {
        calls += 1;
        throw new IntegrationHttpError('unauthorized', 'HubSpot 401');
      }),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(calls).toBe(1);

    const expired = memoryStore({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW - 1 });
    const refused = recording(() => json(400, { status: 'BAD_REFRESH_TOKEN' }));
    await expect(
      hubspotTokenBroker({
        store: expired,
        oauth: CLIENT,
        now: () => NOW,
        fetch: refused.fetch,
      }).access(REF),
    ).rejects.toMatchObject({ reason: 'refused', code: 'unauthorized' });
    await expect(
      hubspotTokenBroker({ store: expired, oauth: null, now: () => NOW }).access(REF),
    ).rejects.toBeInstanceOf(HubspotAuthError);
    // Without the app, a token that has not expired is still used.
    const lasting = memoryStore({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW + 30_000 });
    expect(
      await hubspotTokenBroker({ store: lasting, oauth: null, now: () => NOW }).access(REF),
    ).toEqual({ token: 'a', renewable: false });
    const gone = memoryStore({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW });
    gone.set(null);
    await expect(
      hubspotTokenBroker({ store: gone, oauth: CLIENT, now: () => NOW }).access(REF),
    ).rejects.toMatchObject({ reason: 'gone' });
  });
});
