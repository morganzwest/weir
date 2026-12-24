// "Connect with HubSpot" (D-242): HubSpot's OAuth 2.0 authorization code flow, and the token
// broker every HubSpot caller uses. The app's client ID and secret come from the server's
// environment; tokens go only to the caller that asked, and errors name no token.
//
// The broker hands out a token to call HubSpot with. A private app token is returned as stored.
// An OAuth access token is renewed with its refresh token when it is about to expire, or when
// HubSpot refused it (a 401): one renewal per connection at a time in this process (single
// flight), and across processes under the store's advisory lock, so a refresh token is never
// spent twice. The poller and the webhook sync ask for ten minutes of validity, so they renew in
// the background and flow steps nearly always find a fresh token.

import { type CallOptions, callJson, type FetchLike, IntegrationHttpError } from './http';

export const HUBSPOT_AUTHORIZE_URL = 'https://app.hubspot.com/oauth/authorize';
/** HubSpot's dated OAuth API (the v1 routes are retired on 16 February 2027). */
const HUBSPOT_OAUTH_PATH = '/oauth/2026-03/token';
const OAUTH_API = 'https://api.hubapi.com';
const LABEL = 'HubSpot sign-in';

/** The HubSpot app's credentials (server environment only). Never log or return them. */
export interface HubspotOAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface HubspotOAuthOptions extends CallOptions {
  /** Tests only. */
  baseUrl?: string;
}

/** The app from `WEIR_HUBSPOT_CLIENT_ID` and `WEIR_HUBSPOT_CLIENT_SECRET`, or null when unset. */
export function hubspotOAuthClientFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HubspotOAuthClient | null {
  const clientId = env.WEIR_HUBSPOT_CLIENT_ID?.trim();
  const clientSecret = env.WEIR_HUBSPOT_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Where to send the person to approve the app. */
export function hubspotAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes: readonly string[];
  optionalScopes?: readonly string[];
}): string {
  const query = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: input.scopes.join(' '),
    state: input.state,
  });
  if (input.optionalScopes?.length) query.set('optional_scopes', input.optionalScopes.join(' '));
  return `${HUBSPOT_AUTHORIZE_URL}?${query}`;
}

/** Tokens HubSpot issued. Plain tokens: never log, store or return them. */
export interface HubspotTokens {
  accessToken: string;
  /** HubSpot may or may not send a new refresh token on renewal. */
  refreshToken: string | null;
  expiresInSeconds: number;
}

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 8192 ? value : null;
const idStr = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' && /^\d{1,30}$/.test(value)
      ? value
      : null;

function tokensOf(body: unknown): HubspotTokens {
  const b = obj(body);
  const accessToken = str(b.access_token);
  const expires = Number(b.expires_in);
  if (!accessToken || !Number.isFinite(expires) || expires <= 0) {
    throw new IntegrationHttpError('rejected', 'HubSpot answered the sign-in without a token.');
  }
  return {
    accessToken,
    refreshToken: str(b.refresh_token),
    expiresInSeconds: Math.min(Math.floor(expires), 24 * 3600),
  };
}

function tokenCall(
  path: string,
  form: Record<string, string>,
  options: HubspotOAuthOptions,
): Promise<unknown> {
  return callJson(
    { method: 'POST', url: `${options.baseUrl ?? OAUTH_API}${HUBSPOT_OAUTH_PATH}${path}`, form },
    LABEL,
    options,
  );
}

/** Swaps the code HubSpot sent back for tokens. */
export async function exchangeHubspotCode(
  client: HubspotOAuthClient,
  input: { code: string; redirectUri: string },
  options: HubspotOAuthOptions = {},
): Promise<HubspotTokens & { refreshToken: string }> {
  const tokens = tokensOf(
    await tokenCall(
      '',
      {
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      },
      options,
    ),
  );
  if (!tokens.refreshToken) {
    throw new IntegrationHttpError('rejected', 'HubSpot answered the sign-in without a token.');
  }
  return { ...tokens, refreshToken: tokens.refreshToken };
}

/** A new access token for `refreshToken`. */
export async function refreshHubspotToken(
  client: HubspotOAuthClient,
  refreshToken: string,
  options: HubspotOAuthOptions = {},
): Promise<HubspotTokens> {
  return tokensOf(
    await tokenCall(
      '',
      {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      },
      options,
    ),
  );
}

/** What an access token is for: its account, the user who approved the app, and scopes. */
export interface HubspotTokenInfo {
  portalId: string;
  /** `A-<userId>`: the user who approved the app, when HubSpot says. */
  installerActorId: string | null;
  uiDomain: string | null;
  scopes: string[];
}

export async function introspectHubspotToken(
  client: HubspotOAuthClient,
  accessToken: string,
  options: HubspotOAuthOptions = {},
): Promise<HubspotTokenInfo> {
  const body = obj(
    await tokenCall(
      '/introspect',
      {
        client_id: client.clientId,
        client_secret: client.clientSecret,
        token: accessToken,
        token_type_hint: 'access_token',
      },
      options,
    ),
  );
  const portalId = idStr(body.hub_id);
  if (body.active === false || !portalId) {
    throw new IntegrationHttpError('unauthorized', 'HubSpot did not accept the new token.');
  }
  const userId = idStr(body.user_id);
  const domain = str(body.hub_domain)?.toLowerCase();
  const scopes = (Array.isArray(body.scopes) ? body.scopes : [])
    .filter((s): s is string => typeof s === 'string' && /^[a-z0-9._-]{1,100}$/.test(s))
    .slice(0, 100);
  return {
    portalId,
    installerActorId: userId ? `A-${userId}` : null,
    uiDomain: domain && /^app[a-z0-9-]*\.hubspot\.com$/.test(domain) ? domain : null,
    scopes: [...new Set(scopes)].sort(),
  };
}

/** Revokes a refresh token (its access tokens run until they expire). */
export async function revokeHubspotRefreshToken(
  client: HubspotOAuthClient,
  refreshToken: string,
  options: HubspotOAuthOptions = {},
): Promise<void> {
  await tokenCall(
    '/revoke',
    {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      token: refreshToken,
      token_type_hint: 'refresh_token',
    },
    options,
  );
}

// ---------------------------------------------------------------------------------------------
// The token broker

/** Which connection (same shape as @weir/db's HubspotConnectionRef). */
export interface HubspotRef {
  orgId: string;
  workspaceId: string;
  connectionId: string;
}

type StoredAuth =
  | { kind: 'private_app'; token: string }
  | { kind: 'oauth'; accessToken: string; refreshToken: string; expiresAt: number };

/** Where credentials live (@weir/db's hubspotCredentialStore satisfies it). */
export interface HubspotTokenStore {
  load(ref: HubspotRef): Promise<StoredAuth | null>;
  renew(
    ref: HubspotRef,
    renew: (current: Extract<StoredAuth, { kind: 'oauth' }>) => Promise<{
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
    } | null>,
  ): Promise<StoredAuth | null>;
}

export type HubspotAuthFailure =
  /** HubSpot refused the refresh token (the app was uninstalled or access was revoked). */
  | 'refused'
  /** The token needs renewing and this server has no HubSpot app credentials. */
  | 'not_configured'
  /** The connection no longer exists. */
  | 'gone';

/** The broker could not hand out a token. Never carries a token. */
export class HubspotAuthError extends IntegrationHttpError {
  readonly reason: HubspotAuthFailure;

  constructor(reason: HubspotAuthFailure, cause?: unknown) {
    super(
      reason === 'gone' ? 'not_found' : 'unauthorized',
      reason === 'gone'
        ? 'The HubSpot connection no longer exists.'
        : reason === 'not_configured'
          ? 'Weir cannot renew its HubSpot access: the HubSpot app is not set up on this server.'
          : 'HubSpot refused to renew Weir’s access.',
      cause === undefined ? {} : { cause },
    );
    this.reason = reason;
  }
}

export interface HubspotAccess {
  token: string;
  /** True for OAuth: a refused token may be renewed and tried once more. */
  renewable: boolean;
}

export interface HubspotTokenBroker {
  /**
   * A token to call HubSpot with. `minValidityMs` (default one minute) renews an OAuth token
   * that expires sooner; `rejected` renews it when it is the token HubSpot just refused.
   */
  access(
    ref: HubspotRef,
    options?: { minValidityMs?: number; rejected?: string },
  ): Promise<HubspotAccess>;
}

export interface HubspotTokenBrokerOptions {
  store: HubspotTokenStore;
  /** Null when the server has no HubSpot app: OAuth tokens are used until they expire. */
  oauth: HubspotOAuthClient | null;
  /** Epoch milliseconds (the caller's injected clock; golden rule 4). */
  now: () => number;
  fetch?: FetchLike;
  /** Tests only. */
  baseUrl?: string;
  signal?: AbortSignal;
}

const DEFAULT_VALIDITY_MS = 60_000;

/** Renews OAuth tokens as needed; see the file header. */
export function hubspotTokenBroker(options: HubspotTokenBrokerOptions): HubspotTokenBroker {
  const inFlight = new Map<string, Promise<StoredAuth | null>>();

  const fresh = (
    auth: Extract<StoredAuth, { kind: 'oauth' }>,
    minValidityMs: number,
    rejected?: string,
  ) => auth.expiresAt - options.now() > minValidityMs && auth.accessToken !== rejected;

  async function renew(ref: HubspotRef, minValidityMs: number, rejected?: string) {
    return options.store.renew(ref, async (current) => {
      // Another process may have renewed it while this one waited for the lock.
      if (fresh(current, minValidityMs, rejected)) return null;
      if (!options.oauth) throw new HubspotAuthError('not_configured');
      let tokens: HubspotTokens;
      try {
        tokens = await refreshHubspotToken(options.oauth, current.refreshToken, {
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (
          error instanceof IntegrationHttpError &&
          (error.code === 'rejected' || error.code === 'unauthorized' || error.code === 'forbidden')
        ) {
          throw new HubspotAuthError('refused', error);
        }
        throw error;
      }
      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? current.refreshToken,
        expiresAt: options.now() + tokens.expiresInSeconds * 1000,
      };
    });
  }

  return {
    async access(ref, { minValidityMs = DEFAULT_VALIDITY_MS, rejected } = {}) {
      const stored = await options.store.load(ref);
      if (!stored) throw new HubspotAuthError('gone');
      if (stored.kind === 'private_app') return { token: stored.token, renewable: false };
      if (fresh(stored, minValidityMs, rejected)) {
        return { token: stored.accessToken, renewable: true };
      }
      if (!options.oauth && stored.expiresAt > options.now() && stored.accessToken !== rejected) {
        // No app to renew with: use the token while it lasts.
        return { token: stored.accessToken, renewable: false };
      }
      let pending = inFlight.get(ref.connectionId);
      if (!pending) {
        pending = renew(ref, minValidityMs, rejected).finally(() =>
          inFlight.delete(ref.connectionId),
        );
        inFlight.set(ref.connectionId, pending);
      }
      const renewed = await pending;
      if (!renewed) throw new HubspotAuthError('gone');
      if (renewed.kind === 'private_app') return { token: renewed.token, renewable: false };
      return { token: renewed.accessToken, renewable: true };
    },
  };
}

/**
 * Runs `call` with a token; when HubSpot refuses an OAuth token (401), renews it and runs `call`
 * once more. Private app tokens are not retried.
 */
export async function withHubspotAccess<T>(
  broker: HubspotTokenBroker,
  ref: HubspotRef,
  call: (token: string) => Promise<T>,
  options: { minValidityMs?: number } = {},
): Promise<T> {
  const first = await broker.access(ref, options);
  try {
    return await call(first.token);
  } catch (error) {
    if (
      !first.renewable ||
      !(error instanceof IntegrationHttpError) ||
      error.code !== 'unauthorized'
    ) {
      throw error;
    }
    const second = await broker.access(ref, { ...options, rejected: first.token });
    return call(second.token);
  }
}
