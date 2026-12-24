// Dynamic client registration for the workspace MCP server (RFC 7591, SPEC FR-111, D-263, D-264).
// Anyone may register: a client is only a name and the addresses codes may be sent to, and nothing
// is granted until a person consents in the console. The client secret of a confidential client is
// returned once and stored as its hash.

import { findOAuthClient, insertOAuthClient, newId, type OAuthClientCredential } from '@weir/db';
import {
  MCP_OAUTH_AUTH_METHODS,
  MCP_OAUTH_GRANT_TYPES,
  MCP_OAUTH_LIMITS,
  MCP_OAUTH_SCOPES,
  type McpOAuthAuthMethod,
  type McpOAuthGrantType,
  mcpClientRegistrationSchema,
  redirectUriIssue,
  UNNAMED_MCP_CLIENT,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { RandomBytes } from '../api-keys/secret';
import { type McpOAuthResult, oauthError } from './result';
import { generateMcpOAuthSecret, hashMcpOAuthSecret, mcpOAuthSecretMatches } from './secret';

/** The registration response (RFC 7591 §3.2.1). `client_secret` is shown once. */
export interface RegisteredMcpClient {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: McpOAuthGrantType[];
  response_types: ['code'];
  token_endpoint_auth_method: McpOAuthAuthMethod;
  scope: string;
  client_secret?: string;
  /** 0: the secret does not expire. */
  client_secret_expires_at?: 0;
}

export interface McpOAuthDeps {
  /** Defaults to the system clock. */
  now?: () => Date;
  /** Defaults to node:crypto randomBytes (tests only). */
  random?: RandomBytes;
}

const isAuthMethod = (value: string): value is McpOAuthAuthMethod =>
  (MCP_OAUTH_AUTH_METHODS as readonly string[]).includes(value);
const isGrantType = (value: string): value is McpOAuthGrantType =>
  (MCP_OAUTH_GRANT_TYPES as readonly string[]).includes(value);

/** A display name: control characters removed, spaces collapsed, at most 100 characters. */
function clientName(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '' ? UNNAMED_MCP_CLIENT : cleaned.slice(0, MCP_OAUTH_LIMITS.clientName);
}

/**
 * Registers a client (RFC 7591 §3). Defaults: `client_secret_basic` (RFC 7591 §2) and both grant
 * types, so a client that leaves `grant_types` out can still refresh.
 */
export async function registerMcpClient(
  input: unknown,
  deps: McpOAuthDeps = {},
): Promise<McpOAuthResult<RegisteredMcpClient>> {
  const parsed = mcpClientRegistrationSchema.safeParse(input);
  if (!parsed.success) {
    const redirect = parsed.error.issues.some((issue) => issue.path[0] === 'redirect_uris');
    return oauthError(
      redirect ? 'invalid_redirect_uri' : 'invalid_client_metadata',
      parsed.error.issues[0]?.message ?? 'The client metadata is not valid.',
    );
  }
  const body = parsed.data;
  for (const uri of body.redirect_uris) {
    const issue = redirectUriIssue(uri);
    if (issue) return oauthError('invalid_redirect_uri', issue);
  }
  const authMethod = body.token_endpoint_auth_method ?? 'client_secret_basic';
  if (!isAuthMethod(authMethod)) {
    return oauthError(
      'invalid_client_metadata',
      `token_endpoint_auth_method must be one of ${MCP_OAUTH_AUTH_METHODS.join(', ')}.`,
    );
  }
  const grantTypes = body.grant_types ?? [...MCP_OAUTH_GRANT_TYPES];
  if (!grantTypes.every(isGrantType) || !grantTypes.includes('authorization_code')) {
    return oauthError(
      'invalid_client_metadata',
      'grant_types must include authorization_code and may add refresh_token.',
    );
  }
  const responseTypes = body.response_types ?? ['code'];
  if (responseTypes.length !== 1 || responseTypes[0] !== 'code') {
    return oauthError('invalid_client_metadata', 'response_types must be ["code"].');
  }
  if (body.scope !== undefined) {
    const unknown = body.scope
      .split(' ')
      .filter((s) => s !== '' && !MCP_OAUTH_SCOPES.includes(s as never));
    if (unknown.length > 0)
      return oauthError('invalid_client_metadata', 'scope may only be contracts:call.');
  }

  // D-345: only the first-party Weir CLI is called Weir; nobody else may borrow the name.
  if (body.client_name !== undefined && /^\s*weir\b/i.test(body.client_name)) {
    return oauthError(
      'invalid_client_metadata',
      'client_name may not start with Weir. Choose a name of your own.',
    );
  }
  const now = (deps.now ?? (() => new Date()))();
  const id = newId('ocl');
  const secret = authMethod === 'none' ? null : generateMcpOAuthSecret('clientSecret', deps.random);
  const name = clientName(body.client_name);
  const redirectUris = [...new Set(body.redirect_uris)];
  const grants = MCP_OAUTH_GRANT_TYPES.filter((type) => grantTypes.includes(type));
  await span('mcp_oauth.register', {}, () =>
    insertOAuthClient({
      id,
      name,
      redirectUris,
      authMethod,
      secretHash: secret === null ? null : hashMcpOAuthSecret(secret),
      grantTypes: grants,
    }),
  );
  return {
    ok: true,
    value: {
      client_id: id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: grants,
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      scope: MCP_OAUTH_SCOPES.join(' '),
      ...(secret === null ? {} : { client_secret: secret, client_secret_expires_at: 0 as const }),
    },
  };
}

/** How a client authenticated at the token or revocation endpoint (RFC 6749 §2.3). */
export interface McpClientAuth {
  /** From the form (`client_id`) or the Basic header. */
  clientId: string | null;
  /** From the form (`client_secret`) or the Basic header; null when none was sent. */
  clientSecret: string | null;
}

/**
 * The client named by `auth`, when it authenticated: a public client by its ID alone, a
 * confidential one with its secret (sent in the form or as HTTP Basic). Otherwise `invalid_client`.
 */
export async function authenticateMcpClient(
  auth: McpClientAuth,
): Promise<McpOAuthResult<OAuthClientCredential>> {
  const refuse = () => oauthError('invalid_client', 'The client could not be authenticated.', 401);
  if (!auth.clientId) return refuse();
  const client = await findOAuthClient(auth.clientId);
  if (!client) return refuse();
  if (client.authMethod === 'none') {
    // A public client sending a secret it was never given is confused, not authenticated.
    return auth.clientSecret === null ? { ok: true, value: client } : refuse();
  }
  if (auth.clientSecret === null || client.secretHash === null) return refuse();
  return mcpOAuthSecretMatches(auth.clientSecret, client.secretHash)
    ? { ok: true, value: client }
    : refuse();
}
