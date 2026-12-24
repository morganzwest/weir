// The token and revocation endpoints of the workspace MCP server's OAuth (RFC 6749 §4.1.3 and §6,
// OAuth 2.1 §4.3, RFC 7009, RFC 7636, RFC 8707, SPEC FR-111, D-264).
//
// - authorization_code: the one-time code, the PKCE verifier (S256) and the client that asked for
//   it give an access token (1 hour) and a refresh token (30 days). A code presented twice revokes
//   the grant and everything it issued (RFC 6749 §4.1.2).
// - refresh_token: the refresh token is replaced on every use (rotation). A replaced refresh token
//   presented again means it leaked: the grant and every token it issued are revoked.
// - Revocation: revoking either token revokes the client's access to the workspace (the grant).
//
// A grant only works while its person may still authorise clients in that workspace (D-265).

import {
  findOAuthCodeByPrefix,
  findOAuthTokenByPrefix,
  type OAuthClientCredential,
  type OAuthCodeCredential,
  type OAuthTokenCredential,
  oauthGrants,
  oauthTokens,
  withTenant,
} from '@weir/db';
import {
  CLI_OAUTH_COPY,
  cliResourceWorkspace,
  cliSessionEndsAt,
  isWeirCliClient,
  MCP_OAUTH_SCOPES,
  MCP_OAUTH_SECRET_PATTERNS,
  mcpOAuthPrefix,
  mcpResourceWorkspace,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull } from 'drizzle-orm';
import { authenticateMcpClient, type McpClientAuth, type McpOAuthDeps } from './clients';
import {
  clientActor,
  type GrantLedgerFacts,
  grantTenant,
  issueTokens,
  MCP_OAUTH_SYSTEM_ACTOR,
  personMayAuthorise,
  revokeGrant,
  scopesForClient,
} from './grants';
import { type McpOAuthResult, oauthError } from './result';
import { mcpOAuthSecretMatches, pkceMatches } from './secret';

/** The token response (RFC 6749 §5.1). */
export interface McpTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** Form parameters of a token or revocation request, one value each. */
export type McpOAuthForm = Readonly<Record<string, string | undefined>>;

const BAD_GRANT = 'The authorization grant is not valid, has expired or was revoked.';
const invalidGrant = () => oauthError('invalid_grant', BAD_GRANT);

/** RFC 8707: a `resource` sent with a token request must name the grant's workspace. */
function resourceMismatch(form: McpOAuthForm, workspaceId: string, clientId: string): boolean {
  const resource = form.resource;
  if (resource === undefined) return false;
  const named = isWeirCliClient(clientId)
    ? cliResourceWorkspace(resource)
    : mcpResourceWorkspace(resource);
  return named !== workspaceId;
}

const ledgerFacts = (
  grant: Pick<
    OAuthCodeCredential,
    'grantId' | 'workspaceId' | 'clientId' | 'redirectUri' | 'scopes'
  >,
  client: OAuthClientCredential,
): GrantLedgerFacts => ({
  id: grant.grantId,
  workspaceId: grant.workspaceId,
  clientId: grant.clientId,
  clientName: client.name,
  redirectUri: grant.redirectUri,
  scopes: grant.scopes,
});

const tokenResponse = (
  tokens: { accessToken: string; refreshToken: string; expiresIn: number },
  grant: { clientId: OAuthClientCredential['id']; scopes: readonly string[] },
): McpTokenResponse => ({
  access_token: tokens.accessToken,
  token_type: 'Bearer',
  expires_in: tokens.expiresIn,
  refresh_token: tokens.refreshToken,
  scope: scopesForClient(grant.clientId, grant.scopes).join(' '),
});

async function exchangeCode(
  form: McpOAuthForm,
  client: OAuthClientCredential,
  now: Date,
  deps: McpOAuthDeps,
): Promise<McpOAuthResult<McpTokenResponse>> {
  const code = form.code ?? '';
  if (!MCP_OAUTH_SECRET_PATTERNS.code.test(code)) return invalidGrant();
  const grant = await findOAuthCodeByPrefix(mcpOAuthPrefix(code));
  if (!grant || !mcpOAuthSecretMatches(code, grant.codeHash) || grant.clientId !== client.id) {
    return invalidGrant();
  }
  if (grant.status !== 'active') return invalidGrant();
  const tenant = grantTenant(grant, MCP_OAUTH_SYSTEM_ACTOR);
  if (grant.codeUsedAt !== null) {
    // The code was already exchanged: whoever holds it now may be an attacker (RFC 6749 §4.1.2).
    await withTenant(tenant, (tx) =>
      revokeGrant(tx, tenant, ledgerFacts(grant, client), 'code_reused', null, now),
    );
    return invalidGrant();
  }
  if (Date.parse(grant.codeExpiresAt) <= now.getTime()) return invalidGrant();
  if (form.redirect_uri !== undefined && form.redirect_uri !== grant.redirectUri) {
    return invalidGrant();
  }
  if (!pkceMatches(form.code_verifier ?? '', grant.codeChallenge)) {
    return oauthError('invalid_grant', 'code_verifier does not match the code_challenge.');
  }
  if (resourceMismatch(form, grant.workspaceId, grant.clientId)) {
    return oauthError(
      'invalid_target',
      'resource must be the MCP URL the client was authorised for.',
    );
  }

  return withTenant(grantTenant(grant, clientActor(client)), async (tx) => {
    // Claims the code; a concurrent exchange of the same code finds it used and gets nothing.
    const claimed = await tx
      .update(oauthGrants)
      .set({ codeUsedAt: now.toISOString() })
      .where(
        and(
          eq(oauthGrants.id, grant.grantId),
          eq(oauthGrants.workspaceId, grant.workspaceId),
          eq(oauthGrants.status, 'active'),
          isNull(oauthGrants.codeUsedAt),
        ),
      )
      .returning({ codeUsedAt: oauthGrants.codeUsedAt });
    if (claimed.length !== 1) return invalidGrant();
    if (
      !(await personMayAuthorise(tx, grant.orgId, grant.workspaceId, grant.userId, grant.clientId))
    ) {
      return invalidGrant();
    }
    const tokens = await issueTokens(
      tx,
      { id: grant.grantId, orgId: grant.orgId, workspaceId: grant.workspaceId },
      now,
      deps.random,
    );
    return { ok: true as const, value: tokenResponse(tokens, grant) };
  });
}

async function refresh(
  form: McpOAuthForm,
  client: OAuthClientCredential,
  now: Date,
  deps: McpOAuthDeps,
): Promise<McpOAuthResult<McpTokenResponse>> {
  if (!client.grantTypes.includes('refresh_token')) {
    return oauthError(
      'unauthorized_client',
      'This client did not register the refresh_token grant.',
    );
  }
  const presented = form.refresh_token ?? '';
  if (!MCP_OAUTH_SECRET_PATTERNS.refresh.test(presented)) return invalidGrant();
  const token = await findOAuthTokenByPrefix(mcpOAuthPrefix(presented));
  if (
    token?.kind !== 'refresh' ||
    !mcpOAuthSecretMatches(presented, token.secretHash) ||
    token.clientId !== client.id
  ) {
    return invalidGrant();
  }
  if (token.grantStatus !== 'active' || token.status === 'revoked') return invalidGrant();
  if (token.status === 'rotated') {
    // A replaced refresh token came back: it leaked (OAuth 2.1 §4.3.1). Cut the client off.
    await revokeForReuse(token, client, now);
    return invalidGrant();
  }
  if (Date.parse(token.expiresAt) <= now.getTime()) return invalidGrant();
  const asked = (form.scope ?? '').split(' ').filter((scope) => scope !== '');
  if (asked.some((scope) => !token.scopes.includes(scope))) {
    return oauthError('invalid_scope', 'A refresh cannot add scopes the person did not grant.');
  }
  if (resourceMismatch(form, token.workspaceId, token.clientId)) {
    return oauthError(
      'invalid_target',
      'resource must be the MCP URL the client was authorised for.',
    );
  }

  if (isWeirCliClient(token.clientId) && (await cliSessionEnded(token, client, now))) {
    return oauthError('invalid_grant', CLI_OAUTH_COPY.sessionEnded);
  }

  const outcome = await withTenant(grantTenant(token, clientActor(client)), async (tx) => {
    // Rotates the token; a concurrent refresh with the same token finds it rotated.
    const rotated = await tx
      .update(oauthTokens)
      .set({ status: 'rotated' })
      .where(
        and(
          eq(oauthTokens.id, token.id),
          eq(oauthTokens.workspaceId, token.workspaceId),
          eq(oauthTokens.status, 'active'),
        ),
      )
      .returning({ id: oauthTokens.id });
    if (rotated.length !== 1) return 'reused' as const;
    if (
      !(await personMayAuthorise(tx, token.orgId, token.workspaceId, token.userId, token.clientId))
    ) {
      return 'refused' as const;
    }
    const tokens = await issueTokens(
      tx,
      { id: token.grantId, orgId: token.orgId, workspaceId: token.workspaceId },
      now,
      deps.random,
    );
    return tokenResponse(tokens, token);
  });
  if (outcome === 'reused') {
    await revokeForReuse(token, client, now);
    return invalidGrant();
  }
  if (outcome === 'refused') return invalidGrant();
  return { ok: true, value: outcome };
}

/**
 * D-345: a CLI session ends 90 days after sign-in, however often it refreshed, so SSO and
 * two-factor are checked afresh. Revokes the grant (`cli_session.revoked`, reason `expired`) once
 * the limit has passed and returns true.
 */
async function cliSessionEnded(
  token: OAuthTokenCredential,
  client: OAuthClientCredential,
  now: Date,
): Promise<boolean> {
  const tenant = grantTenant(token, MCP_OAUTH_SYSTEM_ACTOR);
  return withTenant(tenant, async (tx) => {
    const [grant] = await tx
      .select({ createdAt: oauthGrants.createdAt, redirectUri: oauthGrants.redirectUri })
      .from(oauthGrants)
      .where(
        and(eq(oauthGrants.id, token.grantId), eq(oauthGrants.workspaceId, token.workspaceId)),
      );
    if (!grant) return true;
    if (Date.parse(cliSessionEndsAt(grant.createdAt)) > now.getTime()) return false;
    await revokeGrant(
      tx,
      tenant,
      {
        id: token.grantId,
        workspaceId: token.workspaceId,
        clientId: token.clientId,
        clientName: client.name,
        redirectUri: grant.redirectUri,
        scopes: token.scopes,
      },
      'expired',
      null,
      now,
    );
    return true;
  });
}

async function revokeForReuse(
  token: OAuthTokenCredential,
  client: OAuthClientCredential,
  now: Date,
): Promise<void> {
  const tenant = grantTenant(token, MCP_OAUTH_SYSTEM_ACTOR);
  await withTenant(tenant, async (tx) => {
    const [grant] = await tx
      .select({ redirectUri: oauthGrants.redirectUri })
      .from(oauthGrants)
      .where(
        and(eq(oauthGrants.id, token.grantId), eq(oauthGrants.workspaceId, token.workspaceId)),
      );
    await revokeGrant(
      tx,
      tenant,
      {
        id: token.grantId,
        workspaceId: token.workspaceId,
        clientId: token.clientId,
        clientName: client.name,
        redirectUri: grant?.redirectUri ?? '',
        scopes: token.scopes,
      },
      'refresh_token_reused',
      null,
      now,
    );
  });
}

/** POST /oauth/token (RFC 6749 §3.2). */
export async function exchangeMcpToken(
  form: McpOAuthForm,
  auth: McpClientAuth,
  deps: McpOAuthDeps = {},
): Promise<McpOAuthResult<McpTokenResponse>> {
  return span('mcp_oauth.token', {}, async (s) => {
    s.setAttribute('weir.oauth.grant_type', form.grant_type ?? '');
    const grantType = form.grant_type;
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return oauthError(
        'unsupported_grant_type',
        'grant_type must be authorization_code or refresh_token.',
      );
    }
    const client = await authenticateMcpClient(auth);
    if (!client.ok) return client;
    const now = (deps.now ?? (() => new Date()))();
    const result =
      grantType === 'authorization_code'
        ? await exchangeCode(form, client.value, now, deps)
        : await refresh(form, client.value, now, deps);
    s.setAttribute('weir.oauth.result', result.ok ? 'ok' : result.error.error);
    return result;
  });
}

/**
 * POST /oauth/revoke (RFC 7009). Revoking an access or refresh token revokes the client's access to
 * the workspace (the grant and all its tokens). Unknown, malformed or foreign tokens are answered
 * like a successful revocation, as RFC 7009 §2.2 asks.
 */
export async function revokeMcpToken(
  form: McpOAuthForm,
  auth: McpClientAuth,
  deps: McpOAuthDeps = {},
): Promise<McpOAuthResult<null>> {
  return span('mcp_oauth.revoke', {}, async () => {
    const client = await authenticateMcpClient(auth);
    if (!client.ok) return client;
    const presented = form.token ?? '';
    if (
      !MCP_OAUTH_SECRET_PATTERNS.access.test(presented) &&
      !MCP_OAUTH_SECRET_PATTERNS.refresh.test(presented)
    ) {
      return { ok: true, value: null };
    }
    const token = await findOAuthTokenByPrefix(mcpOAuthPrefix(presented));
    if (
      !token ||
      !mcpOAuthSecretMatches(presented, token.secretHash) ||
      token.clientId !== client.value.id ||
      token.grantStatus !== 'active'
    ) {
      return { ok: true, value: null };
    }
    const now = (deps.now ?? (() => new Date()))();
    const tenant = grantTenant(token, clientActor(client.value));
    await withTenant(tenant, async (tx) => {
      const [grant] = await tx
        .select({ redirectUri: oauthGrants.redirectUri })
        .from(oauthGrants)
        .where(
          and(eq(oauthGrants.id, token.grantId), eq(oauthGrants.workspaceId, token.workspaceId)),
        );
      await revokeGrant(
        tx,
        tenant,
        {
          id: token.grantId,
          workspaceId: token.workspaceId,
          clientId: token.clientId,
          clientName: client.value.name,
          redirectUri: grant?.redirectUri ?? '',
          scopes: token.scopes,
        },
        'client',
        null,
        now,
      );
    });
    return { ok: true, value: null };
  });
}

/** Scopes the server supports, space separated (metadata documents). */
export const MCP_OAUTH_SCOPE_STRING = MCP_OAUTH_SCOPES.join(' ');
