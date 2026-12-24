// OAuth (sign in) for outbound MCP connections (D-300, D-301): an Owner or Admin signs Weir in to
// another system's MCP server through that server's own authorisation server.
//
// beginMcpSignIn discovers the authorisation server (RFC 9728, RFC 8414), registers Weir as a
// client (RFC 7591) unless the admin entered a client ID, saves where to get tokens with the
// connection's sealed credentials, and returns the authorisation URL (code + PKCE S256 + state +
// resource) with a sealed pending sign-in for the browser's cookie. The pending sign-in is bound to
// the session, the person, the organisation, the workspace and the connection, and expires after
// 10 minutes. completeMcpSignIn (the console's callback) checks all of that and the state, exchanges
// the code, seals the tokens with the connection's credentials and syncs the connection's tools.
//
// Every request to the server and the authorisation server goes through the SSRF-guarded
// transport. Tokens, codes, the PKCE verifier and the state never reach the browser (other than
// the state in the authorisation URL), the ledger or a log.

import { createHash, timingSafeEqual } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  isId,
  type McpConnectionId,
  mcpConnections,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  chooseTokenAuthMethod,
  createMcpTransport,
  createPkcePair,
  discoverMcpAuthorization,
  exchangeMcpAuthorizationCode,
  isMcpError,
  type McpAuthorizationDiscovery,
  mcpAllowPrivateFromEnv,
  mcpAuthorizationUrl,
  mcpOAuthStateOf,
  newOAuthState,
  registerMcpClient,
  withMcpOAuthGrant,
} from '@weir/mcp-client';
import {
  Forbidden,
  MCP_CONNECTION_COPY,
  type McpOAuthSignInCredentials,
  type McpPendingSignIn,
  type McpSignInStart,
  mcpPendingSignInSchema,
  mcpSignInSecretPurpose,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { openMcpCredentials, sealMcpCredentials } from './credentials';
import { type McpConnectionActor, type McpConnectionDeps, syncMcpConnectionAs } from './manage';
import { loadConnectionView } from './query';

/** How long a started sign-in may take to come back (D-300). */
export const MCP_SIGN_IN_TTL_MS = 10 * 60_000;

const SIGN_IN_TIMEOUT_MS = 20_000;

export interface McpSignInDeps extends McpConnectionDeps {
  /** Clock for the pending sign-in's expiry (tests). */
  now?: () => Date;
}

export interface BeginMcpSignInOptions {
  /** The console's callback URL, registered with the authorisation server. */
  redirectUri: string;
  /** The signed-in session's ID: the sign-in must come back to the same session. */
  sessionId: string;
  /** The organisation's slug, for the console page the callback returns to. */
  orgSlug: string;
}

export interface CompleteMcpSignInInput {
  /** The pending sign-in from the cookie. */
  pending: string;
  /** Query parameters of the callback. */
  state?: string | null | undefined;
  code?: string | null | undefined;
  error?: string | null | undefined;
  sessionId: string;
}

/** How a sign-in ended. */
export interface McpSignInResult {
  outcome: 'connected' | 'failed' | 'cancelled';
  /** Fixed copy for the console. */
  message: string;
  connectionId: string;
}

/** Where a pending sign-in returns to (from the cookie, before the caller is known). */
export interface McpSignInTarget {
  orgId: string;
  orgSlug: string;
  workspaceId: string;
  connectionId: string;
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();
const sameSecret = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

function assertAccess(actor: McpConnectionActor, workspaceId: WorkspaceId) {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

const notSignIn = () =>
  new ValidationFailed(MCP_CONNECTION_COPY.notSignIn, [
    { path: 'auth.kind', message: MCP_CONNECTION_COPY.notSignIn },
  ]);

const invalid = () => new ValidationFailed(MCP_CONNECTION_COPY.signInInvalid);

async function viewOrThrow(tx: Tx, workspaceId: WorkspaceId, id: McpConnectionId) {
  const view = await loadConnectionView(tx, workspaceId, id);
  if (!view) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  return view;
}

/** A failure the console shows (fixed copy), or a rethrow of anything unexpected. */
function failureOf(error: unknown): { message: string } {
  if (isMcpError(error)) return { message: error.message.slice(0, 300) };
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { message: 'The server did not answer in time.' };
  }
  throw error;
}

async function oauthConnection(tenant: TenantCtx, workspaceId: WorkspaceId, id: McpConnectionId) {
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select()
      .from(mcpConnections)
      .where(and(eq(mcpConnections.id, id), eq(mcpConnections.workspaceId, workspaceId))),
  );
  if (!row) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  if (row.authKind !== 'oauth_authorization_code') throw notSignIn();
  return row;
}

async function openSignInCredentials(
  vault: Vault,
  tenant: TenantCtx,
  id: McpConnectionId,
  configEnc: string,
): Promise<McpOAuthSignInCredentials> {
  const credentials = await openMcpCredentials(vault, tenant, id, configEnc);
  if (credentials.kind !== 'oauth_authorization_code') throw notSignIn();
  return credentials;
}

/**
 * Re-seals the connection's credentials with `change` applied to the latest stored ones, under the
 * row lock, and runs `after` in the same transaction.
 */
async function updateSignInCredentials<T>(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  id: McpConnectionId,
  vault: Vault,
  change: (latest: McpOAuthSignInCredentials) => McpOAuthSignInCredentials,
  after: (tx: Tx, row: { name: string }, configEnc: string) => Promise<T>,
): Promise<T> {
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({ name: mcpConnections.name, configEnc: mcpConnections.configEnc })
      .from(mcpConnections)
      .where(and(eq(mcpConnections.id, id), eq(mcpConnections.workspaceId, workspaceId)))
      .for('no key update');
    if (!row) throw new NotFound(MCP_CONNECTION_COPY.notFound);
    const latest = await openSignInCredentials(vault, tenant, id, row.configEnc);
    const configEnc = await sealMcpCredentials(vault, tenant, id, change(latest));
    return after(tx, row, configEnc);
  });
}

/** The connection as it is: a failed sign-in changes nothing (D-300). */
function currentView(tenant: TenantCtx, workspaceId: WorkspaceId, id: McpConnectionId) {
  return withTenant(tenant, (tx) => viewOrThrow(tx, workspaceId, id));
}

function redirectUriOf(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationFailed('The sign-in callback address is not valid.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ValidationFailed('The sign-in callback address is not valid.');
  }
  return url.toString();
}

/**
 * Starts an OAuth sign-in to the connection's server. Owner or Admin. Returns the authorisation
 * URL and the sealed pending sign-in for the session's cookie, or `ok: false` with fixed copy when
 * the server cannot be signed in to (the connection is left as it was).
 */
export async function beginMcpSignIn(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  options: BeginMcpSignInOptions,
  deps: McpSignInDeps,
): Promise<McpSignInStart> {
  assertAccess(actor, workspaceId);
  if (!isId('mcp', connectionId)) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  const { tenant } = actor;
  const userId = tenant.userId;
  if (!userId) throw new Forbidden('Only a person can sign in to an MCP server.');
  const redirectUri = redirectUriOf(options.redirectUri);
  const row = await oauthConnection(tenant, workspaceId, connectionId);
  const credentials = await openSignInCredentials(deps.vault, tenant, row.id, row.configEnc);
  const allowPrivate = deps.allowPrivate ?? mcpAllowPrivateFromEnv();
  const transport = deps.transport ?? createMcpTransport({ allowPrivate });
  const http = {
    transport,
    signal: AbortSignal.timeout(deps.testTimeoutMs ?? SIGN_IN_TIMEOUT_MS),
    allowPrivate,
  };

  let discovery: McpAuthorizationDiscovery;
  let client: NonNullable<McpOAuthSignInCredentials['client']>;
  let registered = false;
  try {
    discovery = await span(
      'mcp_connection.sign_in.discover',
      { orgId: tenant.orgId, workspaceId, 'weir.mcp_connection.id': row.id },
      () => discoverMcpAuthorization(row.url, http),
    );
    const { server } = discovery;
    const scope = credentials.scope ?? discovery.scope;
    const reusable = credentials.client?.registeredFor;
    if (credentials.clientId) {
      client = {
        id: credentials.clientId,
        ...(credentials.clientSecret ? { secret: credentials.clientSecret } : {}),
        authMethod: chooseTokenAuthMethod(server.tokenAuthMethods, !!credentials.clientSecret),
      };
    } else if (
      credentials.client &&
      reusable?.issuer === server.issuer &&
      reusable.redirectUri === redirectUri
    ) {
      client = credentials.client;
    } else {
      const made = await registerMcpClient(server, { redirectUri, scope: scope ?? null }, http);
      client = {
        id: made.clientId,
        ...(made.clientSecret ? { secret: made.clientSecret } : {}),
        authMethod: made.authMethod,
        registeredFor: { issuer: server.issuer, redirectUri },
      };
      registered = true;
    }
  } catch (error) {
    // Nothing changes: the admin who started the sign-in sees why, and a connection that is
    // signed in keeps working.
    const failure = failureOf(error);
    return {
      ok: false,
      message: failure.message,
      connection: await currentView(tenant, workspaceId, row.id),
    };
  }

  const scope = credentials.scope ?? discovery.scope ?? undefined;
  const server = {
    issuer: discovery.server.issuer,
    authorizationEndpoint: discovery.server.authorizationEndpoint,
    tokenEndpoint: discovery.server.tokenEndpoint,
    resource: discovery.resource,
    ...(scope ? { scope } : {}),
  };
  await updateSignInCredentials(
    tenant,
    workspaceId,
    row.id,
    deps.vault,
    (latest) => ({ ...latest, server, client }),
    async (tx, locked, configEnc) => {
      await tx.update(mcpConnections).set({ configEnc }).where(eq(mcpConnections.id, row.id));
      if (registered) {
        await append(tx, tenant, {
          workspaceId,
          type: 'connection.updated',
          actor: tenant.actor,
          subject: { kind: 'mcp_connection', id: row.id },
          summary: `MCP connection “${locked.name}” registered Weir with its authorisation server`,
          payload: { signIn: 'registered', issuerHost: new URL(server.issuer).host },
        });
      }
    },
  );

  const pkce = createPkcePair();
  const state = newOAuthState();
  const expiresAt = (deps.now?.() ?? new Date()).getTime() + MCP_SIGN_IN_TTL_MS;
  const pending: McpPendingSignIn = {
    v: 1,
    orgId: tenant.orgId,
    orgSlug: options.orgSlug,
    workspaceId,
    connectionId: row.id,
    userId,
    session: sha256(options.sessionId).toString('hex'),
    state,
    verifier: pkce.verifier,
    redirectUri,
    expiresAt,
  };
  const sealed = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: mcpSignInSecretPurpose(row.id) },
    JSON.stringify(pending),
  );
  return {
    ok: true,
    authorizationUrl: mcpAuthorizationUrl({
      authorizationEndpoint: server.authorizationEndpoint,
      clientId: client.id,
      redirectUri,
      state,
      codeChallenge: pkce.challenge,
      scope: scope ?? null,
      resource: server.resource,
    }),
    pending: `${tenant.orgId}.${row.id}.${sealed}`,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/** Opens a pending sign-in sealed by beginMcpSignIn, or null when it is not one. */
async function openPending(value: string, vault: Vault): Promise<McpPendingSignIn | null> {
  const [orgId, connectionId, ...rest] = value.split('.');
  const sealed = rest.join('.');
  if (!orgId || !connectionId || !sealed || !isId('org', orgId) || !isId('mcp', connectionId)) {
    return null;
  }
  try {
    const plain = await vault.decrypt(
      { orgId, purpose: mcpSignInSecretPurpose(connectionId) },
      sealed,
    );
    const parsed = mcpPendingSignInSchema.safeParse(JSON.parse(plain));
    if (!parsed.success) return null;
    if (parsed.data.orgId !== orgId || parsed.data.connectionId !== connectionId) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Where a pending sign-in returns to, so the console's callback can resolve the caller's
 * workspace; null when the cookie is not a sign-in Weir sealed. Holds no secret.
 */
export async function peekMcpSignIn(
  pending: string,
  deps: { vault: Vault },
): Promise<McpSignInTarget | null> {
  const opened = await openPending(pending, deps.vault);
  if (!opened) return null;
  return {
    orgId: opened.orgId,
    orgSlug: opened.orgSlug,
    workspaceId: opened.workspaceId,
    connectionId: opened.connectionId,
  };
}

/**
 * Finishes an OAuth sign-in (the console's callback). Owner or Admin, in the session, organisation
 * and workspace that started it, within 10 minutes, with the state it was given. Exchanges the
 * code, seals the tokens with the connection's credentials and syncs its tools. Throws
 * ValidationFailed for a sign-in that is not this caller's or has expired.
 */
export async function completeMcpSignIn(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  input: CompleteMcpSignInInput,
  deps: McpSignInDeps,
): Promise<McpSignInResult> {
  assertAccess(actor, workspaceId);
  const { tenant } = actor;
  const pending = await openPending(input.pending, deps.vault);
  const now = (deps.now?.() ?? new Date()).getTime();
  if (
    !pending ||
    pending.orgId !== tenant.orgId ||
    pending.workspaceId !== workspaceId ||
    pending.userId !== tenant.userId ||
    !sameSecret(pending.session, sha256(input.sessionId).toString('hex')) ||
    pending.expiresAt <= now ||
    !input.state ||
    !sameSecret(pending.state, input.state)
  ) {
    throw invalid();
  }
  const connectionId = pending.connectionId as McpConnectionId;
  if (input.error) {
    // Only `access_denied` is the admin saying no; any other error is the authorisation server
    // refusing the request (invalid_scope, unauthorized_client...), which the console shows as a
    // failed sign-in, not a cancelled one (D-300).
    return input.error === 'access_denied'
      ? { outcome: 'cancelled', message: MCP_CONNECTION_COPY.signInCancelled, connectionId }
      : { outcome: 'failed', message: MCP_CONNECTION_COPY.signInRefused, connectionId };
  }
  if (!input.code) throw invalid();

  const row = await oauthConnection(tenant, workspaceId, connectionId);
  const credentials = await openSignInCredentials(deps.vault, tenant, row.id, row.configEnc);
  const { server } = credentials;
  const oauthClient = mcpOAuthStateOf(credentials).client;
  if (!server || !oauthClient) throw invalid();
  const allowPrivate = deps.allowPrivate ?? mcpAllowPrivateFromEnv();
  const transport = deps.transport ?? createMcpTransport({ allowPrivate });
  let grant: Awaited<ReturnType<typeof exchangeMcpAuthorizationCode>>;
  try {
    grant = await span(
      'mcp_connection.sign_in.exchange',
      { orgId: tenant.orgId, workspaceId, 'weir.mcp_connection.id': row.id },
      () =>
        exchangeMcpAuthorizationCode(
          oauthClient,
          {
            code: input.code ?? '',
            codeVerifier: pending.verifier,
            redirectUri: pending.redirectUri,
          },
          {
            transport,
            allowPrivate,
            signal: AbortSignal.timeout(deps.testTimeoutMs ?? SIGN_IN_TIMEOUT_MS),
            now: () => Date.now(),
          },
        ),
    );
  } catch (error) {
    // Nothing changes (a replayed or refused code must not break a working sign-in).
    return { outcome: 'failed', message: failureOf(error).message, connectionId };
  }

  const signedInAt = new Date(now).toISOString();
  await updateSignInCredentials(
    tenant,
    workspaceId,
    row.id,
    deps.vault,
    (latest) => withMcpOAuthGrant(latest, grant),
    async (tx, locked, configEnc) => {
      await tx
        .update(mcpConnections)
        .set({ configEnc, signedInAt, status: 'untested', lastError: null })
        .where(eq(mcpConnections.id, row.id));
      await append(tx, tenant, {
        workspaceId,
        type: 'connection.updated',
        actor: tenant.actor,
        subject: { kind: 'mcp_connection', id: row.id },
        summary: `MCP connection “${locked.name}” signed in`,
        payload: { signIn: 'connected', issuerHost: new URL(server.issuer).host },
      });
    },
  );
  const synced = await syncMcpConnectionAs(tenant, workspaceId, row.id, deps);
  if (!synced) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  return {
    outcome: synced.ok ? 'connected' : 'failed',
    message: synced.message,
    connectionId,
  };
}
