// Aircall actions as connector tools (D-351, as D-243 for HubSpot): finds the action that is on
// behind a connector contract and runs it against Aircall with the connection's API ID and token.
// Shared by the `mcp` flow step and agent turns through ConnectorTools, so the gateway, approvals
// (D-170), ledger and budgets work as for an MCP tool. Failures are McpError with fixed copy:
// never Aircall's words or a value. Reads only: nothing here writes to the database (golden rule 4).

import {
  type AircallConnectionId,
  aircallActions,
  aircallConnections,
  contracts,
  type OrgId,
  schema,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  AircallActionError,
  type AircallCredentials,
  type FetchLike,
  IntegrationHttpError,
  runAircallAction,
} from '@weir/integrations';
import {
  isRepeatSafe,
  McpError,
  type McpErrorCode,
  type McpToolAnnotations,
} from '@weir/mcp-client';
import {
  AIRCALL_ACTION_DEFINITIONS,
  AIRCALL_COPY,
  type AircallActionName,
  aircallCredentialsPurpose,
} from '@weir/schemas';
import { type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import {
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorTools,
  meetsApprovalTier,
  NO_TOOL_POLICY,
  type ResolvedAircallAction,
  type ToolTenant,
} from './tool-types';

const { policies } = schema;
const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/**
 * What the step and the agent turn know of an action: it changes data in Aircall (so test runs do
 * not call it) and never deletes; whether repeating it is safe depends on the action (an insight
 * card shown again shows twice).
 */
function annotationsOf(action: AircallActionName): McpToolAnnotations {
  return {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: AIRCALL_ACTION_DEFINITIONS[action].repeatSafe,
    openWorldHint: true,
  };
}

export interface AircallActionToolsOptions {
  vault: Vault;
  fetch?: FetchLike;
  /** Tests only: Aircall's API. */
  baseUrl?: string;
}

function mcpErrorOf(
  error: unknown,
  tool: ResolvedAircallAction,
  timedOut: boolean,
): McpError | null {
  const fixed = (
    code: McpErrorCode,
    message: string,
    retryable: boolean,
    extra: { status?: number | null; maybeApplied?: boolean } = {},
  ) =>
    new McpError(code, message, {
      // A call that may have reached Aircall is repeated only when repeats are safe.
      retryable: retryable && (!extra.maybeApplied || isRepeatSafe(tool.annotations)),
      maybeApplied: extra.maybeApplied ?? false,
      ...(extra.status ? { status: extra.status } : {}),
      cause: error,
    });
  if (error instanceof AircallActionError) {
    const { status } = error;
    switch (error.code) {
      case 'unauthorized':
        return fixed('auth', error.message, false, { status });
      case 'rate_limited':
        return fixed('http_status', error.message, true, { status: 429 });
      case 'unavailable':
        return fixed('network', error.message, true, { status, maybeApplied: error.maybeApplied });
      default:
        return fixed('tool_error', error.message, false, { status });
    }
  }
  if (error instanceof IntegrationHttpError) {
    if (error.code === 'rate_limited') {
      return fixed('http_status', AIRCALL_COPY.rateLimited, true, { status: 429 });
    }
    return fixed('network', AIRCALL_COPY.unavailable, error.retryable, { status: error.status });
  }
  if (error instanceof VaultError) {
    if (error.code === 'vault_unavailable') return null;
    return fixed('auth', AIRCALL_COPY.unreadable(tool.connectionName), false);
  }
  if (error instanceof SyntaxError) {
    return fixed('auth', AIRCALL_COPY.unreadable(tool.connectionName), false);
  }
  if (timedOut) {
    return fixed('timeout', AIRCALL_COPY.unavailable, true, { maybeApplied: true });
  }
  return null;
}

/** Aircall actions behind connector contracts (D-351). */
export function storedAircallActions(options: AircallActionToolsOptions): {
  resolve(tenant: ToolTenant, contractName: string): Promise<ResolvedAircallAction | null>;
  call: (
    tool: ResolvedAircallAction,
    args: Record<string, unknown>,
    callOptions: Parameters<ConnectorTools['call']>[2],
  ) => Promise<Record<string, unknown>>;
} {
  const tenantOf = (tenant: { orgId: string; workspaceId: string }) => ({
    orgId: tenant.orgId as OrgId,
    workspaceIds: [tenant.workspaceId as WorkspaceId],
    actor: ENGINE_ACTOR,
  });
  return {
    async resolve(tenant, contractName) {
      const [row] = await withTenant(tenantOf(tenant), (tx) =>
        tx
          .select({
            connectionId: aircallConnections.id,
            connectionName: aircallConnections.name,
            action: aircallActions.action,
            requireApproval: aircallActions.requireApproval,
            contractName: contracts.name,
            risk: contracts.risk,
            approvalTier: policies.approvalTier,
          })
          .from(contracts)
          .innerJoin(aircallActions, eq(aircallActions.contractId, contracts.id))
          .innerJoin(aircallConnections, eq(aircallConnections.id, aircallActions.connectionId))
          .leftJoin(policies, eq(policies.workspaceId, contracts.workspaceId))
          .where(
            and(
              eq(contracts.workspaceId, tenant.workspaceId as WorkspaceId),
              eq(contracts.name, contractName),
              eq(contracts.status, 'active'),
              eq(aircallActions.enabled, true),
            ),
          ),
      );
      if (!row) return null;
      return {
        kind: 'aircall',
        connectionId: row.connectionId,
        connectionName: row.connectionName,
        tool: row.action,
        action: row.action,
        contractName: row.contractName,
        annotations: annotationsOf(row.action),
        requireApproval: row.requireApproval,
        needsApproval: row.requireApproval || meetsApprovalTier(row.risk, row.approvalTier),
        policy: NO_TOOL_POLICY,
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
      };
    },

    async call(tool, args, { idempotencyKey, signal }) {
      const timeout = AbortSignal.timeout(CONNECTOR_CALL_TIMEOUT_MS);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        const [row] = await withTenant(tenantOf(tool), (tx) =>
          tx
            .select({ credentialsEnc: aircallConnections.credentialsEnc })
            .from(aircallConnections)
            .where(eq(aircallConnections.id, tool.connectionId as AircallConnectionId)),
        );
        if (!row) {
          throw new McpError('auth', AIRCALL_COPY.unreadable(tool.connectionName), {
            retryable: false,
            maybeApplied: false,
          });
        }
        const opened = JSON.parse(
          await options.vault.decrypt(
            { orgId: tool.orgId, purpose: aircallCredentialsPurpose(tool.connectionId) },
            row.credentialsEnc,
          ),
        ) as Partial<AircallCredentials>;
        if (typeof opened.apiId !== 'string' || typeof opened.apiToken !== 'string') {
          throw new SyntaxError('Aircall credentials are malformed.');
        }
        return await runAircallAction(
          { apiId: opened.apiId, apiToken: opened.apiToken },
          tool.action,
          args,
          { idempotencyKey },
          {
            ...(options.fetch ? { fetch: options.fetch } : {}),
            ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
            signal: combined,
          },
        );
      } catch (error) {
        if (error instanceof McpError) throw error;
        if (signal.aborted) {
          // The job was cancelled; the call may have reached Aircall.
          throw new McpError('aborted', AIRCALL_COPY.unavailable, {
            retryable: isRepeatSafe(tool.annotations),
            maybeApplied: true,
            cause: error,
          });
        }
        const mapped = mcpErrorOf(error, tool, timeout.aborted);
        if (mapped) throw mapped;
        throw error;
      }
    },
  };
}
