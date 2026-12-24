// Where an OAuth (sign in) connection's tokens live for the engine (D-301): sealed in the
// connection's `config_enc`, like core's store (packages/core/src/connectors/oauth-store.ts; the
// engine does not depend on core).
//
// A refreshed access token is saved back here, in the store's own short transaction under the
// connection's row lock, never in the step's or the turn's state: like call limits (D-227) it is
// connection state, not run state, and a rotated refresh token must be saved even when the step
// later fails. A refresh the authorisation server refuses drops the tokens and marks the connection
// failed with fixed copy (D-301), so an admin sees "Reconnect".

import {
  type McpConnectionId,
  mcpConnections,
  type OrgId,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  MCP_OAUTH_COPY,
  McpError,
  type McpOAuthStore,
  mcpOAuthStateOf,
  withMcpOAuthGrant,
} from '@weir/mcp-client';
import {
  MCP_CONNECTION_COPY,
  mcpConnectionSecretPurpose,
  mcpCredentialsSchema,
} from '@weir/schemas';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** The connection's tokens, read and saved under its row lock by the engine. */
export function engineOAuthStore(target: {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: string;
  vault: Vault;
}): McpOAuthStore {
  const { orgId, workspaceId, vault } = target;
  const connectionId = target.connectionId as McpConnectionId;
  const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR };
  const scope = { orgId, purpose: mcpConnectionSecretPurpose(connectionId) };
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
        const credentials = mcpCredentialsSchema.parse(
          JSON.parse(await vault.decrypt(scope, row.configEnc)),
        );
        if (credentials.kind !== 'oauth_authorization_code') throw signInNeeded();
        const result = await fn(mcpOAuthStateOf(credentials));
        if (!result.save && !result.expired) return result.value;
        const next = withMcpOAuthGrant(credentials, result.expired ? null : (result.save ?? null));
        const configEnc = await vault.encrypt(scope, JSON.stringify(next));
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
            actor: ENGINE_ACTOR,
            subject: { kind: 'mcp_connection', id: connectionId },
            summary: `MCP connection “${row.name}” sign-in expired`,
            payload: { signIn: 'expired' },
          });
        }
        return result.value;
      }),
  };
}
