// The OAuth client side of `weir login` (D-345): discovery, the authorisation URL,
// the code exchange, refreshing and revoking. The CLI is a first-party public client: no secret.

import { CliError, EXIT } from '../errors';

/** The pre-registered first-party client (seeded by migration on the server). */
export const WEIR_CLI_CLIENT_ID = 'ocl_000000000000000000000000c1';

/** Every scope the CLI asks for by default; the consent screen disables those a role lacks. */
export const CLI_SCOPES = [
  'events:write',
  'contracts:call',
  'runs:read',
  'runs:write',
  'approvals:write',
  'ledger:read',
  'flows:read',
  'flows:write',
  'flows:publish',
] as const;

export interface ServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** ISO 8601. */
  accessExpiresAt: string;
  scopes: string[];
}

type Fetch = typeof fetch;

/** The authorisation server metadata (RFC 8414) of an API host. */
export async function discover(host: string, fetchImpl: Fetch): Promise<ServerMetadata> {
  const url = `${host}/.well-known/oauth-authorization-server`;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  } catch {
    throw new CliError(
      EXIT.unavailable,
      `Could not reach ${host}. Check the host and your connection.`,
    );
  }
  if (!response.ok) {
    throw new CliError(
      response.status >= 500 ? EXIT.unavailable : EXIT.notSignedIn,
      `${host} does not offer sign-in (${response.status}). Check the host, or use an API key.`,
    );
  }
  const metadata = (await response.json()) as Partial<ServerMetadata>;
  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    throw new CliError(EXIT.notSignedIn, `${host} sent incomplete sign-in metadata.`);
  }
  return metadata as ServerMetadata;
}

export interface AuthorizeParams {
  redirectUri: string;
  challenge: string;
  state: string;
  scopes: readonly string[];
  /** RFC 8707: narrows the consent screen to one workspace. */
  resource?: string | undefined;
  cliVersion: string;
  os: string;
}

export function authorizeUrl(metadata: ServerMetadata, params: AuthorizeParams): string {
  const url = new URL(metadata.authorization_endpoint);
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: WEIR_CLI_CLIENT_ID,
    redirect_uri: params.redirectUri,
    code_challenge: params.challenge,
    code_challenge_method: 'S256',
    state: params.state,
    scope: params.scopes.join(' '),
    cli_version: params.cliVersion,
    cli_os: params.os,
  });
  if (params.resource) query.set('resource', params.resource);
  url.search = query.toString();
  return url.toString();
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postForm(
  url: string,
  form: Record<string, string>,
  fetchImpl: Fetch,
): Promise<{ status: number; body: TokenResponse }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(form).toString(),
    });
  } catch {
    throw new CliError(EXIT.unavailable, 'Could not reach Weir. Check your connection.');
  }
  const text = await response.text();
  let body: TokenResponse = {};
  try {
    body = text ? (JSON.parse(text) as TokenResponse) : {};
  } catch {
    // Not JSON: handled below by the status.
  }
  return { status: response.status, body };
}

function tokenSet(body: TokenResponse, now: Date): TokenSet {
  if (!body.access_token || !body.refresh_token) {
    throw new CliError(EXIT.unexpected, 'The token endpoint answered without tokens.');
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    accessExpiresAt: new Date(now.getTime() + (body.expires_in ?? 3600) * 1000).toISOString(),
    scopes: (body.scope ?? '').split(' ').filter(Boolean),
  };
}

export async function exchangeCode(
  metadata: ServerMetadata,
  input: { code: string; verifier: string; redirectUri: string },
  fetchImpl: Fetch,
  now: Date,
): Promise<TokenSet> {
  const { status, body } = await postForm(
    metadata.token_endpoint,
    {
      grant_type: 'authorization_code',
      code: input.code,
      code_verifier: input.verifier,
      client_id: WEIR_CLI_CLIENT_ID,
      redirect_uri: input.redirectUri,
    },
    fetchImpl,
  );
  if (status >= 500) throw new CliError(EXIT.unavailable, `Weir is unavailable (${status}).`);
  if (status !== 200) {
    throw new CliError(
      EXIT.notSignedIn,
      `Sign-in failed: ${body.error_description ?? body.error ?? `HTTP ${status}`}. Run weir login again.`,
    );
  }
  return tokenSet(body, now);
}

/** A refresh the server refused: the session is over. */
export const sessionEnded = (profile: string): CliError =>
  new CliError(
    EXIT.notSignedIn,
    `The session for profile "${profile}" has ended: it was revoked, expired or reached its 90-day limit. Run weir login${profile === 'default' ? '' : ` --profile ${profile}`} to sign in again.`,
  );

export async function refreshTokens(
  metadata: ServerMetadata,
  refreshToken: string,
  profile: string,
  fetchImpl: Fetch,
  now: Date,
): Promise<TokenSet> {
  const { status, body } = await postForm(
    metadata.token_endpoint,
    { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: WEIR_CLI_CLIENT_ID },
    fetchImpl,
  );
  if (status === 200) return tokenSet(body, now);
  if (status >= 500 || status === 429) {
    throw new CliError(EXIT.unavailable, `Weir is unavailable (${status}). Try again shortly.`);
  }
  throw sessionEnded(profile);
}

/** Revokes the refresh token, which ends the grant and every token it issued. */
export async function revokeToken(
  metadata: ServerMetadata,
  refreshToken: string,
  fetchImpl: Fetch,
): Promise<boolean> {
  if (!metadata.revocation_endpoint) return false;
  const { status } = await postForm(
    metadata.revocation_endpoint,
    { token: refreshToken, token_type_hint: 'refresh_token', client_id: WEIR_CLI_CLIENT_ID },
    fetchImpl,
  );
  return status === 200;
}
