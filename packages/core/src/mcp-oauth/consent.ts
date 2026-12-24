// The authorization endpoint of the workspace MCP server's OAuth (RFC 6749 §4.1, OAuth 2.1, RFC
// 7636, RFC 8707, SPEC FR-111, D-264, D-265). The console's consent screen calls these: it shows
// the client's name and where the person will be sent back, lets them choose the organisation,
// the workspace and the scope, and on "Allow" a grant bound to that person and workspace is created
// with a one-time authorization code.
//
// Errors in the client or its redirect URI are shown on the page and never redirected (an open
// redirect otherwise); every other error is sent back to the client's redirect URI as
// `error=…&state=…`, as RFC 6749 §4.1.2.1 asks.

import { roleCan } from '@weir/auth/authz';
import { type SessionFactors, twoFactorGate } from '@weir/auth/two-factor-policy';
import {
  findOAuthClient,
  isId,
  newId,
  type OAuthClientId,
  oauthGrants,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  CLI_OAUTH_COPY,
  CLI_OAUTH_SCOPES,
  cliConsentSchema,
  cliOsFamily,
  cliResourceWorkspace,
  cliVersion,
  isWeirCliClient,
  MCP_OAUTH_COPY,
  MCP_OAUTH_LIFETIMES,
  MCP_OAUTH_SCOPES,
  type McpOAuthScope,
  mcpAuthorizationRequestSchema,
  mcpConsentSchema,
  mcpOAuthPrefix,
  mcpResourceWorkspace,
  PKCE_CHALLENGE_PATTERN,
  redirectHost,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { listOrganisationWorkspaces } from '../identity/switcher';
import {
  membershipQuery,
  resolveWorkspaceAccess,
  type SessionUser,
  userActor,
} from '../identity/tenancy';
import { cliScopesForRole } from './cli';
import type { McpOAuthDeps } from './clients';
import { grantLedgerEntry, isUniqueViolation } from './grants';
import { generateMcpOAuthSecret, hashMcpOAuthSecret } from './secret';

/** A valid authorisation request, as the consent screen shows it. */
export interface McpAuthorizationRequest {
  clientId: OAuthClientId;
  clientName: string;
  redirectUri: string;
  /** Where the person is sent back to: the redirect URI's host (or scheme for app links). */
  redirectHost: string;
  state: string | null;
  codeChallenge: string;
  /** The scopes the client asked for (all of them when it named none). */
  scopes: McpOAuthScope[] | (typeof CLI_OAUTH_SCOPES)[number][];
  /** The workspace whose MCP URL the client connected to (RFC 8707 `resource`), or null. */
  resourceWorkspaceId: WorkspaceId | null;
  /** The first-party Weir CLI (D-345): its own consent screen and rules. */
  cli: { os: string; version: string | null } | null;
}

/** What the console does next: show the request, show an error, or send the browser back. */
export type McpAuthorizationCheck =
  | { kind: 'ok'; request: McpAuthorizationRequest }
  | { kind: 'error'; message: string }
  | { kind: 'redirect'; url: string };

/** The person on the consent screen: who they are and how this session signed in. */
export interface McpConsentPerson extends SessionUser {
  factors: SessionFactors;
}

/** An organisation the person may authorise clients in, with its active workspaces. */
export interface McpConsentOrganisation {
  slug: string;
  name: string;
  workspaces: { id: WorkspaceId; name: string }[];
  /** `setup`: the organisation requires two-factor and this session does not meet it. */
  twoFactor: 'allow' | 'setup';
  /** The person's role there, and for the Weir CLI the scopes it can use (D-346). */
  role: string;
  usableScopes: string[];
}

/** The outcome of "Allow" or "Deny". */
export type McpConsentOutcome =
  | { kind: 'redirect'; url: string }
  | {
      kind: 'error';
      code: 'invalid' | 'not_found' | 'forbidden' | 'two_factor';
      message: string;
    };

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a requested redirect URI is one the client registered: exactly, or (RFC 8252 §7.3) a
 * loopback http URI that differs only in its port, since native apps listen on any free port.
 */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let url: URL;
  try {
    url = new URL(requested);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) return false;
  return registered.some((candidate) => {
    try {
      const reg = new URL(candidate);
      return (
        reg.protocol === 'http:' &&
        reg.hostname === url.hostname &&
        reg.pathname === url.pathname &&
        reg.search === url.search
      );
    } catch {
      return false;
    }
  });
}

/** The redirect URI with these parameters added to its query (RFC 6749 §4.1.2). */
export function authorizationRedirect(
  redirectUri: string,
  params: Record<string, string | null>,
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(name, value);
  }
  return url.toString();
}

const clientError = (
  redirectUri: string,
  state: string | null,
  error: string,
  description: string,
): McpAuthorizationCheck => ({
  kind: 'redirect',
  url: authorizationRedirect(redirectUri, { error, error_description: description, state }),
});

/** Validates an authorisation request from the query string (one value per parameter). */
export async function checkMcpAuthorizationRequest(raw: unknown): Promise<McpAuthorizationCheck> {
  const parsed = mcpAuthorizationRequestSchema.safeParse(raw);
  if (!parsed.success) return { kind: 'error', message: MCP_OAUTH_COPY.invalidRequest };
  const request = parsed.data;
  const client = request.client_id ? await findOAuthClient(request.client_id) : null;
  if (!client) return { kind: 'error', message: MCP_OAUTH_COPY.unknownClient };
  const redirectUri =
    request.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (redirectUri === undefined || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return { kind: 'error', message: MCP_OAUTH_COPY.badRedirect };
  }

  // From here on the client is told what was wrong, at an address it registered.
  const state = request.state ?? null;
  if (request.response_type !== 'code') {
    return clientError(redirectUri, state, 'unsupported_response_type', 'Use response_type=code.');
  }
  if (request.code_challenge_method !== 'S256' || !request.code_challenge) {
    return clientError(redirectUri, state, 'invalid_request', 'PKCE with S256 is required.');
  }
  if (!PKCE_CHALLENGE_PATTERN.test(request.code_challenge)) {
    return clientError(redirectUri, state, 'invalid_request', 'code_challenge is not valid.');
  }
  const cli = isWeirCliClient(client.id);
  const supported: readonly string[] = cli ? CLI_OAUTH_SCOPES : MCP_OAUTH_SCOPES;
  const asked = (request.scope ?? '').split(' ').filter((scope) => scope !== '');
  if (asked.some((scope) => !supported.includes(scope))) {
    return clientError(
      redirectUri,
      state,
      'invalid_scope',
      cli ? 'Ask only for API key scopes.' : 'The only scope is contracts:call.',
    );
  }
  let resourceWorkspaceId: WorkspaceId | null = null;
  if (request.resource !== undefined) {
    const workspace = cli
      ? cliResourceWorkspace(request.resource)
      : mcpResourceWorkspace(request.resource);
    if (!workspace || !isId('ws', workspace)) {
      return clientError(
        redirectUri,
        state,
        'invalid_target',
        cli
          ? 'resource must be the API v1 URL of a Weir workspace.'
          : 'resource must be the MCP URL of a Weir workspace.',
      );
    }
    resourceWorkspaceId = workspace;
  }
  return {
    kind: 'ok',
    request: {
      clientId: client.id,
      clientName: client.name,
      redirectUri,
      redirectHost: redirectHost(redirectUri),
      state,
      codeChallenge: request.code_challenge,
      scopes: cli
        ? CLI_OAUTH_SCOPES.filter((scope) => asked.length === 0 || asked.includes(scope))
        : MCP_OAUTH_SCOPES.filter((scope) => asked.length === 0 || asked.includes(scope)),
      resourceWorkspaceId,
      cli: cli
        ? {
            os: cliOsFamily(request.cli_os),
            version: cliVersion(request.cli_version),
          }
        : null,
    },
  };
}

/**
 * The organisations where the person may authorise MCP clients (D-265: roles that may create API
 * keys), with their active workspaces and whether this session meets the two-factor rule.
 */
export async function mcpConsentOptions(
  person: McpConsentPerson,
  options: { cli?: boolean } = {},
): Promise<McpConsentOrganisation[]> {
  if (!isId('usr', person.id)) return [];
  const userId: UserId = person.id;
  return span('mcp_oauth.consent_options', {}, async () => {
    const memberships = await withUser({ userId, actor: userActor(userId, person.name) }, (tx) =>
      membershipQuery(tx, userId),
    );
    const found: McpConsentOrganisation[] = [];
    for (const membership of memberships) {
      // D-346: any active member may sign in to the CLI; MCP clients need owners or admins.
      const usableScopes = options.cli ? cliScopesForRole(membership.role) : [...MCP_OAUTH_SCOPES];
      if (options.cli ? usableScopes.length === 0 : !roleCan(membership.role, 'api_keys:manage')) {
        continue;
      }
      const workspaceList = await listOrganisationWorkspaces({
        orgId: membership.orgId,
        workspaceIds: [],
        userId,
        actor: userActor(userId, person.name),
      });
      if (workspaceList.length === 0) continue;
      found.push({
        slug: membership.slug,
        name: membership.name,
        workspaces: workspaceList,
        twoFactor: twoFactorGate({ requireMfa: membership.requireMfa, ...person.factors }),
        role: membership.role,
        usableScopes,
      });
    }
    return found.sort((a, b) => a.name.localeCompare(b.name, 'en-GB'));
  });
}

const CODE_ATTEMPTS = 5;

/**
 * "Allow": creates the grant and its authorization code in the chosen workspace, writes
 * `mcp_client.authorized` and returns where to send the browser (D-265). Refuses a workspace the
 * person cannot open, a role that may not create API keys, a session that does not meet the
 * organisation's two-factor rule and a workspace other than the one the client's MCP URL names.
 */
export async function authorizeMcpClient(
  person: McpConsentPerson,
  raw: unknown,
  choice: unknown,
  deps: McpOAuthDeps = {},
): Promise<McpConsentOutcome | Extract<McpAuthorizationCheck, { kind: 'redirect' }>> {
  const check = await checkMcpAuthorizationRequest(raw);
  if (check.kind === 'error') return { kind: 'error', code: 'invalid', message: check.message };
  if (check.kind === 'redirect') return check;
  const { request } = check;

  const chosen = (request.cli ? cliConsentSchema : mcpConsentSchema).safeParse(choice);
  if (!chosen.success) {
    return { kind: 'error', code: 'invalid', message: chosen.error.issues[0]?.message ?? '' };
  }
  const { org, workspaceId } = chosen.data;
  const scopes: string[] = chosen.data.scopes;
  if (!scopes.every((scope) => (request.scopes as readonly string[]).includes(scope))) {
    return { kind: 'error', code: 'invalid', message: MCP_OAUTH_COPY.scopeNotRequested };
  }
  const access = await resolveWorkspaceAccess(person, org, workspaceId);
  if (!access) return { kind: 'error', code: 'not_found', message: 'Workspace not found.' };
  if (request.cli) {
    // D-346: only scopes the person's role can use; the role is checked again on every request.
    const usable = cliScopesForRole(access.member.role);
    if (!scopes.every((scope) => (usable as string[]).includes(scope))) {
      return {
        kind: 'error',
        code: 'forbidden',
        message: CLI_OAUTH_COPY.roleCannot(access.member.role),
      };
    }
  } else if (!roleCan(access.member.role, 'api_keys:manage')) {
    return { kind: 'error', code: 'forbidden', message: MCP_OAUTH_COPY.forbidden };
  }
  if (twoFactorGate({ requireMfa: access.org.requireMfa, ...person.factors }) === 'setup') {
    return { kind: 'error', code: 'two_factor', message: MCP_OAUTH_COPY.twoFactor };
  }
  if (request.resourceWorkspaceId !== null && request.resourceWorkspaceId !== access.workspace.id) {
    return {
      kind: 'error',
      code: 'invalid',
      message: request.cli ? CLI_OAUTH_COPY.resourceWorkspace : MCP_OAUTH_COPY.resourceWorkspace,
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const tenant = access.tenant;
  const userId = person.id as UserId;
  const code = await span(
    'mcp_oauth.authorize',
    { orgId: tenant.orgId, workspaceId: access.workspace.id },
    () =>
      withTenant(tenant, async (tx) => {
        const grantId = newId('ogr');
        for (let attempt = 1; ; attempt++) {
          const secret = generateMcpOAuthSecret('code', deps.random);
          try {
            await tx.transaction((sp) =>
              sp.insert(oauthGrants).values({
                id: grantId,
                orgId: tenant.orgId,
                workspaceId: access.workspace.id,
                clientId: request.clientId,
                userId,
                scopes,
                codePrefix: mcpOAuthPrefix(secret),
                codeHash: hashMcpOAuthSecret(secret),
                codeChallenge: request.codeChallenge,
                redirectUri: request.redirectUri,
                codeExpiresAt: new Date(
                  now.getTime() + MCP_OAUTH_LIFETIMES.code * 1000,
                ).toISOString(),
                ...(request.cli ? { cliOs: request.cli.os, cliVersion: request.cli.version } : {}),
              }),
            );
            await append(
              tx,
              tenant,
              grantLedgerEntry(
                'mcp_client.authorized',
                {
                  id: grantId,
                  workspaceId: access.workspace.id,
                  clientId: request.clientId,
                  clientName: request.clientName,
                  redirectUri: request.redirectUri,
                  scopes,
                },
                tenant.actor,
                undefined,
                request.cli ? { os: request.cli.os, cliVersion: request.cli.version } : undefined,
              ),
            );
            return secret;
          } catch (error) {
            if (attempt < CODE_ATTEMPTS && isUniqueViolation(error)) continue;
            throw error;
          }
        }
      }),
  );
  return {
    kind: 'redirect',
    url: authorizationRedirect(request.redirectUri, { code, state: request.state }),
  };
}

/** "Deny": sends the browser back to the client with `access_denied`. */
export async function denyMcpAuthorization(raw: unknown): Promise<McpConsentOutcome> {
  const check = await checkMcpAuthorizationRequest(raw);
  if (check.kind === 'error') return { kind: 'error', code: 'invalid', message: check.message };
  if (check.kind === 'redirect') return check;
  return {
    kind: 'redirect',
    url: authorizationRedirect(check.request.redirectUri, {
      error: 'access_denied',
      error_description: 'The person did not allow access.',
      state: check.request.state,
    }),
  };
}
