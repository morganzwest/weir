// Where an OAuth (sign in) connection's tokens live for core (D-301): sealed in the connection's
// `config_enc`. A refresh runs under the connection's row lock (`for no key update`), so one
// process refreshes at a time and a rotated refresh token is used once; new tokens are sealed and
// saved in the same transaction. A refresh the authorisation server refuses drops the tokens and
// marks the connection failed with fixed copy, so the console offers "Reconnect".
//
// The engine keeps its own copy of this store (packages/engine/src/connectors/oauth-store.ts):
// it does not depend on core.

import {
  type McpConnectionId,
  mcpConnections,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  createMcpOAuthTokenSource,
  MCP_OAUTH_COPY,
  type McpAuth,
  McpError,
  type McpOAuthStore,
  type McpTransport,
  mcpOAuthStateOf,
  storedMcpOAuthTokens,
  withMcpOAuthGrant,
} from '@weir/mcp-client';
import { MCP_CONNECTION_COPY, type McpCredentials } from '@weir/schemas';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { openMcpCredentials, sealMcpCredentials } from './credentials';

export interface ConnectionOAuthTarget {
  tenant: TenantCtx;
  workspaceId: WorkspaceId;
  connectionId: McpConnectionId;
  vault: Vault;
}

/** The connection's tokens, read and saved under its row lock. */
function connectionOAuthStore(target: ConnectionOAuthTarget): McpOAuthStore {
  const { tenant, workspaceId, connectionId, vault } = target;
  return {
    locked: (fn) =>
      withTenant(tenant, async (tx) => {
        const [row] = await tx
          .select({
            name: mcpConnections.name,
            authKind: mcpConnections.authKind,
            configEnc: mcpConnections.configEnc,
          })
          .from(mcpConnections)
          .where(
            and(eq(mcpConnections.id, connectionId), eq(mcpConnections.workspaceId, workspaceId)),
          )
          .for('no key update');
        const signInNeeded = () =>
          new McpError('auth', MCP_OAUTH_COPY.signInNeeded, { retryable: false });
        if (row?.authKind !== 'oauth_authorization_code') throw signInNeeded();
        const credentials = await openMcpCredentials(vault, tenant, connectionId, row.configEnc);
        if (credentials.kind !== 'oauth_authorization_code') throw signInNeeded();
        const result = await fn(mcpOAuthStateOf(credentials));
        if (!result.save && !result.expired) return result.value;
        const next = withMcpOAuthGrant(credentials, result.expired ? null : (result.save ?? null));
        const configEnc = await sealMcpCredentials(vault, tenant, connectionId, next);
        await tx
          .update(mcpConnections)
          .set({
            configEnc,
            ...(result.expired
              ? {
                  status: 'failed' as const,
                  lastError: MCP_CONNECTION_COPY.signInExpired,
                  signedInAt: null,
                }
              : {}),
          })
          .where(eq(mcpConnections.id, connectionId));
        if (result.expired) {
          await append(tx, tenant, {
            workspaceId,
            type: 'connection.updated',
            actor: tenant.actor,
            subject: { kind: 'mcp_connection', id: connectionId },
            summary: `MCP connection “${row.name}” sign-in expired`,
            payload: { signIn: 'expired' },
          });
        }
        return result.value;
      }),
  };
}

/**
 * The MCP client's view of stored credentials, with a token source that refreshes and saves the
 * tokens of an OAuth (sign in) connection. Holds secrets: never log or return it.
 */
export function connectionAuth(
  credentials: McpCredentials,
  target: ConnectionOAuthTarget & { transport: McpTransport; allowPrivate: boolean },
): McpAuth {
  if (credentials.kind !== 'oauth_authorization_code') return mcpAuthOfPlain(credentials);
  return {
    kind: 'oauth_authorization_code',
    tokens: createMcpOAuthTokenSource({
      key: target.connectionId,
      state: mcpOAuthStateOf(credentials),
      store: connectionOAuthStore(target),
      transport: target.transport,
      allowPrivate: target.allowPrivate,
      now: () => Date.now(),
    }),
  };
}

/**
 * The MCP client's view of stored credentials. OAuth (sign in) gets the stored access token only
 * (no refresh); `connectionAuth` gives one that refreshes.
 */
export function mcpAuthOfPlain(credentials: McpCredentials): McpAuth {
  switch (credentials.kind) {
    case 'none':
      return { kind: 'none' };
    case 'bearer':
      return { kind: 'bearer', token: credentials.token };
    case 'oauth_client_credentials':
      return {
        kind: 'oauth_client_credentials',
        tokenUrl: credentials.tokenUrl,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        ...(credentials.scope ? { scope: credentials.scope } : {}),
      };
    case 'oauth_authorization_code':
      return {
        kind: 'oauth_authorization_code',
        tokens: storedMcpOAuthTokens(mcpOAuthStateOf(credentials).grant),
      };
  }
}
