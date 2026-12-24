// OAuth 2.1 for Weir's own workspace MCP server (SPEC FR-111, D-263 to D-266). Weir is the
// authorisation server: MCP clients register themselves (RFC 7591), send a person to the console's
// consent screen (authorization code with PKCE, S256 only) and get an access token bound to that
// person and one workspace, with a rotating refresh token. Shared by the core services, the api's
// OAuth endpoints and the console's consent screen and MCP tab.

import { z } from 'zod';
import { API_KEY_SCOPES, type ApiKeyScope } from './api-key';
import { typeIdString } from './event';

/** Scopes an MCP client may ask for (D-265). `contracts:call` is the only one. */
export const MCP_OAUTH_SCOPES = ['contracts:call'] as const;
export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

/** How the consent screen names each scope. */
export const MCP_OAUTH_SCOPE_LABELS: Readonly<Record<McpOAuthScope, string>> = {
  'contracts:call': 'Call the active contracts of the workspace as tools',
};

export const isMcpOAuthScope = (value: unknown): value is McpOAuthScope =>
  typeof value === 'string' && (MCP_OAUTH_SCOPES as readonly string[]).includes(value);

/**
 * Every secret Weir issues starts with a tag, so secret scanners recognise leaked ones (D-264):
 * client secrets, authorization codes, access tokens and refresh tokens.
 */
export const MCP_OAUTH_TAGS = {
  clientSecret: 'wcs_',
  code: 'wac_',
  access: 'wat_',
  refresh: 'wrt_',
} as const;
export type McpOAuthSecretKind = keyof typeof MCP_OAUTH_TAGS;

/** Characters after the tag: 40 lower-case Crockford base32 characters (200 random bits). */
export const MCP_OAUTH_SECRET_RANDOM_LENGTH = 40;
/** SEC-04 style: the first 12 characters (tag and 8 random) find the row; only a hash is stored. */
export const MCP_OAUTH_PREFIX_LENGTH = 12;

const secretPattern = (tag: string) => new RegExp(`^${tag}[0-9a-hjkmnp-tv-z]{40}$`);

/** A whole secret of each kind. */
export const MCP_OAUTH_SECRET_PATTERNS: Readonly<Record<McpOAuthSecretKind, RegExp>> = {
  clientSecret: secretPattern(MCP_OAUTH_TAGS.clientSecret),
  code: secretPattern(MCP_OAUTH_TAGS.code),
  access: secretPattern(MCP_OAUTH_TAGS.access),
  refresh: secretPattern(MCP_OAUTH_TAGS.refresh),
};

/** The lookup prefix of a secret. Does not validate it. */
export const mcpOAuthPrefix = (secret: string): string => secret.slice(0, MCP_OAUTH_PREFIX_LENGTH);

/** True when a bearer token is shaped like a Weir OAuth access token (not an API key). */
export const isMcpOAuthAccessToken = (token: string): boolean =>
  token.startsWith(MCP_OAUTH_TAGS.access);

/** Lifetimes in seconds (D-264). */
export const MCP_OAUTH_LIFETIMES = {
  /** An authorization code must be exchanged within 5 minutes, once. */
  code: 300,
  /** Access tokens last an hour. */
  access: 3_600,
  /** Refresh tokens last 30 days and are replaced on every use. */
  refresh: 30 * 86_400,
} as const;

/** Client authentication at the token and revocation endpoints (RFC 7591 §2). */
export const MCP_OAUTH_AUTH_METHODS = [
  'none',
  'client_secret_post',
  'client_secret_basic',
] as const;
export type McpOAuthAuthMethod = (typeof MCP_OAUTH_AUTH_METHODS)[number];

export const MCP_OAUTH_GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;
export type McpOAuthGrantType = (typeof MCP_OAUTH_GRANT_TYPES)[number];

export const MCP_OAUTH_LIMITS = {
  /** Client name shown on the consent screen and in the MCP tab. */
  clientName: 100,
  redirectUris: 10,
  redirectUri: 2_000,
  /** `state` is echoed back to the client unchanged. */
  state: 2_000,
  resource: 2_000,
} as const;

/** Shown when a client registered without a name. */
export const UNNAMED_MCP_CLIENT = 'Unnamed MCP client';

/** Schemes a redirect URI may never use: they run code or read local data in the browser. */
const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SCHEME = /^[a-z][a-z0-9+.-]*:$/;

/**
 * Why a redirect URI may not be registered, or null when it may (D-264, RFC 8252, OAuth 2.1
 * §2.3.1): an absolute URI without a fragment; `https`, plain `http` only to a loopback host (a
 * native app's local listener), or a private-use scheme such as `cursor://`.
 */
export function redirectUriIssue(value: string): string | null {
  if (value.length === 0 || value.length > MCP_OAUTH_LIMITS.redirectUri) {
    return `Redirect URIs must be 1 to ${MCP_OAUTH_LIMITS.redirectUri} characters.`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Redirect URIs must be absolute URIs.';
  }
  if (value.includes('#')) return 'Redirect URIs must not contain a fragment.';
  const scheme = url.protocol.toLowerCase();
  if (!SCHEME.test(scheme) || BLOCKED_SCHEMES.has(scheme)) {
    return 'This redirect URI scheme is not allowed.';
  }
  if (scheme === 'http:' && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    return 'Plain http redirect URIs must point to localhost, 127.0.0.1 or [::1]. Use https.';
  }
  if ((scheme === 'http:' || scheme === 'https:') && url.username + url.password !== '') {
    return 'Redirect URIs must not contain a user name or password.';
  }
  return null;
}

/** What the consent screen shows as where the person is sent back to. */
export function redirectHost(value: string): string {
  try {
    const url = new URL(value);
    return url.host || `${url.protocol}//`;
  } catch {
    return value.slice(0, 100);
  }
}

/**
 * Dynamic client registration request (RFC 7591 §2). Unknown metadata is ignored, as the RFC
 * allows; `logo_uri` and `client_uri` are never shown (a client names itself, Weir does not load
 * anything it points to).
 */
export const mcpClientRegistrationSchema = z.object({
  redirect_uris: z
    .array(z.string())
    .min(1, 'Register at least one redirect URI.')
    .max(
      MCP_OAUTH_LIMITS.redirectUris,
      `Register at most ${MCP_OAUTH_LIMITS.redirectUris} redirect URIs.`,
    ),
  client_name: z.string().optional(),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().optional(),
});
export type McpClientRegistrationInput = z.input<typeof mcpClientRegistrationSchema>;

/** PKCE (RFC 7636): a code verifier, and an S256 challenge (base64url SHA-256, 43 characters). */
export const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
export const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The workspace an MCP resource URL names (`…/v1/mcp/{ws}` or `…/mcp/{ws}`), or null. */
export function mcpResourceWorkspace(resource: string): string | null {
  if (resource.length > MCP_OAUTH_LIMITS.resource) return null;
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const match = /^\/(?:v1\/)?mcp\/(ws_[0-7][0-9a-hjkmnp-tv-z]{25})\/?$/.exec(url.pathname);
  return match?.[1] ?? null;
}

/** The authorisation request as the consent screen received it (all strings, as sent). */
export const mcpAuthorizationRequestSchema = z.object({
  response_type: z.string().max(100).optional(),
  client_id: z.string().max(100).optional(),
  redirect_uri: z.string().max(MCP_OAUTH_LIMITS.redirectUri).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
  state: z.string().max(MCP_OAUTH_LIMITS.state).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(MCP_OAUTH_LIMITS.resource).optional(),
  /** Weir CLI only (D-345): the OS family and version it runs, shown in the console. */
  cli_os: z.string().max(20).optional(),
  cli_version: z.string().max(40).optional(),
});
export type McpAuthorizationRequestInput = z.input<typeof mcpAuthorizationRequestSchema>;

/** The person's choice on the consent screen: organisation, workspace and scopes (D-265). */
export const mcpConsentSchema = z.strictObject({
  org: z.string().min(1).max(100),
  workspaceId: z.string().min(1).max(64),
  scopes: z
    .array(z.enum(MCP_OAUTH_SCOPES, 'Choose scopes from the list.'))
    .min(1, 'Choose at least one scope.')
    .transform((scopes) => MCP_OAUTH_SCOPES.filter((scope) => scopes.includes(scope))),
});
export type McpConsentInput = z.input<typeof mcpConsentSchema>;

/** An authorised OAuth client of a workspace, as the MCP tab lists it. Never carries a secret. */
export const mcpOAuthClientRowSchema = z.object({
  grantId: typeIdString('ogr'),
  clientId: typeIdString('ocl'),
  clientName: z.string(),
  redirectHost: z.string(),
  scopes: z.array(z.enum(MCP_OAUTH_SCOPES)),
  authorisedBy: typeIdString('usr').nullable(),
  /** The person's name while they are a member of the organisation, else null. */
  authorisedByName: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type McpOAuthClientRow = z.infer<typeof mcpOAuthClientRowSchema>;

/** Console and api copy (D-264, D-265, D-266). British English, no em dashes. */
export const MCP_OAUTH_COPY = {
  // Consent screen.
  consentTitle: (client: string) => `Allow ${client} to use Weir?`,
  forbidden: 'Only owners and admins can authorise MCP clients for a workspace.',
  unknownClient:
    'This MCP client is not registered with Weir. Remove the server from the client and add it again.',
  badRedirect:
    'The address this client asked to return to is not one it registered, so Weir will not send you there.',
  requestExpired: 'This request is no longer valid. Start connecting from the client again.',
  invalidRequest: 'This request is not valid. Start connecting from the client again.',
  scopeNotRequested: 'Choose only the access the client asked for.',
  twoFactor:
    'This organisation requires two-factor authentication. Set it up, then authorise the client again.',
  noOrganisations:
    'You are not an owner or admin of any organisation, so you cannot authorise MCP clients. Ask an owner or admin to connect this client.',
  resourceWorkspace:
    'This client connected to the MCP URL of another workspace. Authorise it for that workspace.',
  // Bearer authentication on /mcp.
  missingCredential:
    'Send an API key or an OAuth access token in the Authorization header as Bearer followed by the token.',
  invalidToken: 'The access token is not valid. Authorise the client again.',
  expiredToken: 'The access token has expired. Refresh it or authorise the client again.',
  revokedToken: 'This client’s access to the workspace was revoked. Authorise the client again.',
  otherWorkspace:
    'This access token is for another workspace. Authorise the client for this workspace.',
  // MCP tab.
  revoked: (client: string) => `${client} can no longer use this workspace.`,
  alreadyRevoked: 'This client’s access was already revoked.',
  grantNotFound: 'Authorised client not found.',
} as const;

// ---------------------------------------------------------------------------------------------
// The Weir CLI (D-345): a first-party public client on the same authorisation server. Its grants
// act on API v1 and the live stream (never on /mcp), as the person, limited by the scopes they
// allowed and by their current role.

/** The `client_id` of the Weir CLI, seeded by migration 0069 with `first_party` set. */
export const WEIR_CLI_CLIENT_ID = 'ocl_000000000000000000000000c1';
export const WEIR_CLI_CLIENT_NAME = 'Weir CLI';

/** True for the first-party CLI client. */
export const isWeirCliClient = (clientId: string): boolean => clientId === WEIR_CLI_CLIENT_ID;

/** Scopes the CLI may ask for: every API key scope (D-346). */
export const CLI_OAUTH_SCOPES = API_KEY_SCOPES;
export type CliOAuthScope = ApiKeyScope;

export const isCliOAuthScope = (value: unknown): value is CliOAuthScope =>
  typeof value === 'string' && (CLI_OAUTH_SCOPES as readonly string[]).includes(value);

/** A CLI session ends this many days after sign-in, however often it refreshes (D-345). */
export const CLI_SESSION_MAX_DAYS = 90;

/** When a CLI session that began at `createdAt` must end. ISO 8601 UTC. */
export function cliSessionEndsAt(createdAt: string): string {
  return new Date(Date.parse(createdAt) + CLI_SESSION_MAX_DAYS * 86_400_000).toISOString();
}

/** Operating system families the CLI reports on sign-in, shown in the console. */
export const CLI_OS_FAMILIES = ['macos', 'windows', 'linux', 'other'] as const;
export type CliOsFamily = (typeof CLI_OS_FAMILIES)[number];
export const CLI_OS_LABELS: Readonly<Record<CliOsFamily, string>> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  other: 'another system',
};

/** A semver-like version the CLI reports, at most 32 characters. */
export const CLI_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,20})?$/;

/** The OS family a sign-in reported, or `other` for anything unknown. */
export const cliOsFamily = (value: string | undefined): CliOsFamily =>
  (CLI_OS_FAMILIES as readonly string[]).includes(value ?? '') ? (value as CliOsFamily) : 'other';

/** The CLI version a sign-in reported, or null when missing or malformed. */
export const cliVersion = (value: string | undefined): string | null =>
  value !== undefined && value.length <= 32 && CLI_VERSION_PATTERN.test(value) ? value : null;

/** The workspace a CLI `resource` names (`…/v1/workspaces/{ws}`), or null (RFC 8707). */
export function cliResourceWorkspace(resource: string): string | null {
  if (resource.length > MCP_OAUTH_LIMITS.resource) return null;
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const match = /^\/v1\/workspaces\/(ws_[0-7][0-9a-hjkmnp-tv-z]{25})\/?$/.exec(url.pathname);
  return match?.[1] ?? null;
}

/** The person's choice on the CLI consent screen. */
export const cliConsentSchema = z.strictObject({
  org: z.string().min(1).max(100),
  workspaceId: z.string().min(1).max(64),
  scopes: z
    .array(z.enum(CLI_OAUTH_SCOPES, 'Choose scopes from the list.'))
    .min(1, 'Choose at least one scope.')
    .transform((scopes) => CLI_OAUTH_SCOPES.filter((scope) => scopes.includes(scope))),
});

/** A person's own CLI session, as account settings lists it. Never carries a secret. */
export const cliSessionRowSchema = z.object({
  grantId: typeIdString('ogr'),
  orgName: z.string(),
  workspaceName: z.string(),
  os: z.enum(CLI_OS_FAMILIES),
  cliVersion: z.string().nullable(),
  scopes: z.array(z.enum(CLI_OAUTH_SCOPES)),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  endsAt: z.string(),
});
export type CliSessionRow = z.infer<typeof cliSessionRowSchema>;

/** Console and api copy for the CLI (D-345). British English, no em dashes. */
export const CLI_OAUTH_COPY = {
  consentTitle: 'Sign in to the Weir CLI',
  consentLead:
    'The Weir CLI on your computer is asking to act as you in one workspace. It can only do what you allow here and what your role allows.',
  noOrganisations:
    'You are not an active member of any organisation, so you cannot sign in to the Weir CLI.',
  roleCannot: (role: string) => `Your role (${role}) cannot use this.`,
  resourceWorkspace:
    'The CLI asked for another workspace. Choose that workspace, or run weir login again without --workspace.',
  mcpTokenOnV1:
    'This access token belongs to an MCP client, which can only use the MCP server. Use an API key or sign in with the Weir CLI.',
  cliTokenOnMcp: 'This access token belongs to the Weir CLI, which cannot use the MCP server.',
  sessionEnded: `This CLI session ended ${CLI_SESSION_MAX_DAYS} days after sign-in. Run weir login again.`,
  revoked:
    'The CLI on this device is signed out on its next command. This is recorded in the ledger.',
  alreadyRevoked: 'This session was already signed out.',
  notFound: 'Session not found.',
} as const;
