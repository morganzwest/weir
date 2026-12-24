// MCP connections (T7.10, outbound MCP connectors): a remote MCP server a workspace connects to,
// its credentials (sealed by the vault) and the tools it lists. Shared by the core service, the
// engine and the console (Developers > Connections). The URL's SSRF check lives in
// @weir/mcp-client; here are the shapes, limits and copy.

import { z } from 'zod';
import { CONTRACT_RISKS, type ContractRisk } from './contract';
import type { McpToolPolicy } from './mcp-tool-policy';

export const MCP_AUTH_KINDS = [
  'none',
  'bearer',
  'oauth_client_credentials',
  'oauth_authorization_code',
] as const;
export type McpAuthKind = (typeof MCP_AUTH_KINDS)[number];

export const MCP_AUTH_LABELS: Readonly<Record<McpAuthKind, string>> = {
  none: 'No authentication',
  bearer: 'Bearer token',
  oauth_client_credentials: 'OAuth client credentials',
  // D-300: an admin signs in through the server's authorisation server (code + PKCE).
  oauth_authorization_code: 'OAuth (sign in)',
};

/** How Weir authenticates to a token endpoint (RFC 8414 `token_endpoint_auth_methods`). */
export const MCP_OAUTH_TOKEN_AUTH_METHODS = [
  'none',
  'client_secret_basic',
  'client_secret_post',
] as const;
export type McpOAuthTokenAuthMethod = (typeof MCP_OAUTH_TOKEN_AUTH_METHODS)[number];

export const MCP_CONNECTION_STATUSES = ['untested', 'connected', 'failed'] as const;
export type McpConnectionStatus = (typeof MCP_CONNECTION_STATUSES)[number];

export const MCP_CONNECTION_LIMITS = {
  nameMin: 3,
  nameMax: 100,
  urlMax: 2000,
  secretMax: 4000,
  clientIdMax: 300,
  scopeMax: 500,
  /** Access and refresh tokens an authorisation server issues (JWTs included). */
  oauthTokenMax: 16_000,
} as const;

/** Names the connection's contracts, for example `pms` gives `pms.get_availability`. */
export const MCP_PREFIX_PATTERN = /^[a-z][a-z0-9_]{1,30}$/;

export const MCP_CONNECTION_COPY = {
  nameShort: `Names need at least ${MCP_CONNECTION_LIMITS.nameMin} characters.`,
  nameLong: `Names can be at most ${MCP_CONNECTION_LIMITS.nameMax} characters.`,
  prefix: 'Use 2 to 31 lower case letters, digits or _, starting with a letter, for example pms.',
  prefixTaken: 'Another connection in this workspace already uses this prefix.',
  url: 'Enter the full URL of the MCP server, for example https://mcp.example.com/mcp.',
  token: 'Enter the token.',
  tokenCharacters:
    'The token contains a space, a line break or a character that cannot be sent. Copy it again as one line.',
  tokenUrl: 'Enter the https URL of the token endpoint.',
  clientId: 'Enter the client ID.',
  clientSecret: 'Enter the client secret.',
  notFound: 'Connection not found.',
  toolNotFound: 'Tool not found. Test the connection to refresh its tools.',
  toolUnavailable: 'The server no longer lists this tool, so it cannot be enabled.',
  contractTaken: (name: string) =>
    `A contract named ${name} already exists in this workspace and does not belong to this connection.`,
  forbidden:
    'Your role does not allow this action. Ask an owner or admin of your organisation for access.',
  connected: (count: number) =>
    `Connected. The server lists ${count} ${count === 1 ? 'tool' : 'tools'}.`,
  // D-300, D-301: OAuth (sign in). Fixed copy: never the authorisation server's own words.
  clientIdForSecret: 'Enter the client ID that goes with this secret.',
  signInNeeded: 'Sign in to this server to finish connecting it.',
  signInExpired:
    'Weir’s sign-in to this server has expired or was withdrawn. Reconnect to sign in again.',
  signInInvalid:
    'This sign-in has expired or was started in another session. Start it again from Developers > Connections.',
  signInCancelled: 'Sign-in was cancelled, so nothing changed.',
  signInRefused:
    'The authorisation server refused the sign-in. Try again, or check the client ID and secret.',
  notSignIn: 'This connection does not sign in with OAuth.',
} as const;

export const mcpConnectionNameSchema = z
  .string()
  .trim()
  .min(MCP_CONNECTION_LIMITS.nameMin, MCP_CONNECTION_COPY.nameShort)
  .max(MCP_CONNECTION_LIMITS.nameMax, MCP_CONNECTION_COPY.nameLong);

export const mcpPrefixSchema = z
  .string()
  .trim()
  .regex(MCP_PREFIX_PATTERN, MCP_CONNECTION_COPY.prefix);

const secret = (message: string) =>
  z.string().trim().min(1, message).max(MCP_CONNECTION_LIMITS.secretMax, message);

/**
 * A bearer token goes into the `Authorization` header, so it must be visible ASCII with no
 * spaces (RFC 6750). A token pasted with a line break, an ellipsis or a zero-width character
 * would otherwise be saved and then fail on every request.
 */
const HEADER_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

const noneCredentials = z.strictObject({ kind: z.literal('none') });
const oauthCredentials = z.strictObject({
  kind: z.literal('oauth_client_credentials'),
  tokenUrl: z
    .string()
    .trim()
    .min(1, MCP_CONNECTION_COPY.tokenUrl)
    .max(MCP_CONNECTION_LIMITS.urlMax, MCP_CONNECTION_COPY.tokenUrl),
  clientId: z
    .string()
    .trim()
    .min(1, MCP_CONNECTION_COPY.clientId)
    .max(MCP_CONNECTION_LIMITS.clientIdMax, MCP_CONNECTION_COPY.clientId),
  clientSecret: secret(MCP_CONNECTION_COPY.clientSecret),
  scope: z.string().trim().max(MCP_CONNECTION_LIMITS.scopeMax).optional(),
});

const url = z.string().min(1).max(MCP_CONNECTION_LIMITS.urlMax);
const oauthToken = z.string().min(1).max(MCP_CONNECTION_LIMITS.oauthTokenMax);

/**
 * OAuth (sign in), as stored (D-300, D-301). The admin's optional client ID, secret and scope;
 * then, from the last sign-in, where to get tokens (`server`), the client in use (`client`, one
 * Weir registered itself when `registeredFor` is set) and the tokens (`grant`; gone when Weir's
 * sign-in expired). `expiresAt` is epoch milliseconds, or null when the server gave no lifetime.
 */
export const mcpOAuthSignInCredentialsSchema = z.strictObject({
  kind: z.literal('oauth_authorization_code'),
  clientId: z.string().max(MCP_CONNECTION_LIMITS.clientIdMax).optional(),
  clientSecret: z.string().max(MCP_CONNECTION_LIMITS.secretMax).optional(),
  scope: z.string().max(MCP_CONNECTION_LIMITS.scopeMax).optional(),
  server: z
    .strictObject({
      issuer: url,
      authorizationEndpoint: url,
      tokenEndpoint: url,
      /** The resource indicator sent with every request (RFC 8707). */
      resource: url,
      /** The scope asked for: the admin's, or what the server asked for. */
      scope: z.string().max(MCP_CONNECTION_LIMITS.scopeMax).optional(),
    })
    .optional(),
  client: z
    .strictObject({
      id: z.string().min(1).max(MCP_CONNECTION_LIMITS.clientIdMax),
      secret: z.string().max(MCP_CONNECTION_LIMITS.secretMax).optional(),
      authMethod: z.enum(MCP_OAUTH_TOKEN_AUTH_METHODS),
      registeredFor: z.strictObject({ issuer: url, redirectUri: url }).optional(),
    })
    .optional(),
  grant: z
    .strictObject({
      accessToken: oauthToken,
      refreshToken: oauthToken.optional(),
      expiresAt: z.number().int().nonnegative().nullable(),
    })
    .optional(),
});
export type McpOAuthSignInCredentials = z.infer<typeof mcpOAuthSignInCredentialsSchema>;

/**
 * The credentials, as sealed in `mcp_connections.config_enc`. Never logged or returned. Kept
 * lenient so credentials saved before the token check still open; the MCP client refuses a
 * token it cannot send with a clear error.
 */
export const mcpCredentialsSchema = z.discriminatedUnion('kind', [
  noneCredentials,
  z.strictObject({ kind: z.literal('bearer'), token: secret(MCP_CONNECTION_COPY.token) }),
  oauthCredentials,
  mcpOAuthSignInCredentialsSchema,
]);
export type McpCredentials = z.infer<typeof mcpCredentialsSchema>;

/** An optional text field of a form: blank is "not given". */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : undefined));

/**
 * OAuth (sign in) as an admin enters it: a client ID (and secret) from the server's admin, or
 * nothing to let Weir register itself (RFC 7591); an optional scope. The rest comes at sign-in.
 */
const oauthSignInInput = z
  .strictObject({
    kind: z.literal('oauth_authorization_code'),
    clientId: optionalText(MCP_CONNECTION_LIMITS.clientIdMax).refine(
      (value) => value === undefined || HEADER_TOKEN_PATTERN.test(value),
      MCP_CONNECTION_COPY.clientId,
    ),
    clientSecret: optionalText(MCP_CONNECTION_LIMITS.secretMax),
    scope: optionalText(MCP_CONNECTION_LIMITS.scopeMax),
  })
  .superRefine((value, ctx) => {
    if (value.clientSecret && !value.clientId) {
      ctx.addIssue({
        code: 'custom',
        path: ['clientId'],
        message: MCP_CONNECTION_COPY.clientIdForSecret,
      });
    }
  });

/** Credentials as an admin enters them: a bearer token must be sendable in a header. */
const mcpCredentialsInputSchema = z.discriminatedUnion('kind', [
  noneCredentials,
  z.strictObject({
    kind: z.literal('bearer'),
    token: secret(MCP_CONNECTION_COPY.token).regex(
      HEADER_TOKEN_PATTERN,
      MCP_CONNECTION_COPY.tokenCharacters,
    ),
  }),
  oauthCredentials,
  oauthSignInInput,
]);

/** The vault purpose that binds sealed credentials to one connection (SEC-03). */
export const mcpConnectionSecretPurpose = (connectionId: string) =>
  `mcp-connection:${connectionId}`;

export const createMcpConnectionSchema = z.strictObject({
  name: mcpConnectionNameSchema,
  prefix: mcpPrefixSchema,
  url: z
    .string()
    .trim()
    .min(1, MCP_CONNECTION_COPY.url)
    .max(MCP_CONNECTION_LIMITS.urlMax, MCP_CONNECTION_COPY.url),
  auth: mcpCredentialsInputSchema,
});
export type CreateMcpConnectionInput = z.input<typeof createMcpConnectionSchema>;

/** New credentials and/or name; the URL, prefix and auth kind are fixed. */
export const updateMcpConnectionSchema = z.strictObject({
  name: mcpConnectionNameSchema.optional(),
  auth: mcpCredentialsInputSchema.optional(),
});
export type UpdateMcpConnectionInput = z.input<typeof updateMcpConnectionSchema>;

/** An admin's changes to one tool. `riskOverride: null` goes back to the annotation tier. */
export const updateMcpToolSchema = z.strictObject({
  enabled: z.boolean().optional(),
  riskOverride: z.enum(CONTRACT_RISKS).nullable().optional(),
  requireApproval: z.boolean().optional(),
});
export type UpdateMcpToolInput = z.input<typeof updateMcpToolSchema>;

export interface McpToolAnnotationsView {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A tool as the console shows it. */
export interface McpToolView {
  connectionId: string;
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: McpToolAnnotationsView;
  available: boolean;
  enabled: boolean;
  /** `<prefix>.<tool>`: the connector contract's name (whether or not it exists yet). */
  contractName: string;
  contractId: string | null;
  /** The tier from the annotations. */
  suggestedRisk: ContractRisk;
  riskOverride: ContractRisk | null;
  /** `riskOverride ?? suggestedRisk`. */
  risk: ContractRisk;
  requireApproval: boolean;
  /** Why the tool cannot be enabled (its arguments cannot be contract fields), or null. */
  problem: string | null;
  /** D-223 to D-227: redaction, locked arguments, cache time and call limits (`{}` for none). */
  policy: McpToolPolicy;
  /** True when the stored policy could not be read: the engine refuses to call until it is saved. */
  policyUnreadable: boolean;
}

/** A connection as the console shows it: never its credentials. */
export interface McpConnectionView {
  id: string;
  workspaceId: string;
  name: string;
  prefix: string;
  url: string;
  authKind: McpAuthKind;
  status: McpConnectionStatus;
  serverName: string | null;
  serverVersion: string | null;
  protocolVersion: string | null;
  /** The last sync (a test, "Sync now" or the automatic re-sync, D-302): "Last synced". */
  lastTestedAt: string | null;
  lastError: string | null;
  /**
   * OAuth (sign in) only: when an admin last signed in; null before the first sign-in and once
   * Weir's sign-in expired (the console then offers "Sign in" or "Reconnect", D-301).
   */
  signedInAt: string | null;
  createdAt: string;
  tools: McpToolView[];
}

/** What a test of a connection found. */
export interface McpTestResult {
  ok: boolean;
  /** Fixed copy: "Connected. The server lists 2 tools." or the failure. */
  message: string;
  connection: McpConnectionView;
}

/** How a sync of a connection's tools started (D-302). */
export const MCP_SYNC_TRIGGERS = ['manual', 'schedule', 'tools_changed'] as const;
export type McpSyncTrigger = (typeof MCP_SYNC_TRIGGERS)[number];

/** The start of an OAuth sign-in (D-300): where to send the admin's browser. */
export type McpSignInStart =
  | {
      ok: true;
      /** The authorisation server's URL with the request, PKCE challenge and state. */
      authorizationUrl: string;
      /** Sealed sign-in state for the session's cookie; opened only by Weir. */
      pending: string;
      /** When the sign-in must be finished (ISO). */
      expiresAt: string;
    }
  | { ok: false; message: string; connection: McpConnectionView };

/** The vault purpose of a pending sign-in (state, PKCE verifier, binding, D-300). */
export const mcpSignInSecretPurpose = (connectionId: string) => `mcp-sign-in:${connectionId}`;

/**
 * A pending OAuth sign-in (D-300), sealed with `mcpSignInSecretPurpose` into the browser's cookie:
 * bound to the organisation, workspace, connection, person and session (SHA-256 of the session ID,
 * hex), with the state, the PKCE verifier and the redirect URI. `expiresAt` is epoch milliseconds.
 */
export const mcpPendingSignInSchema = z.strictObject({
  v: z.literal(1),
  orgId: z.string(),
  orgSlug: z.string(),
  workspaceId: z.string(),
  connectionId: z.string(),
  userId: z.string(),
  session: z.string(),
  state: z.string(),
  verifier: z.string(),
  redirectUri: z.string(),
  expiresAt: z.number(),
});
export type McpPendingSignIn = z.infer<typeof mcpPendingSignInSchema>;
