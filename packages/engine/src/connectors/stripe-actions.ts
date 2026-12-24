// Stripe built-in actions as connector tools (D-350): finds the action that is on behind a
// connector contract and runs it against Stripe with the connection's key. Shared by the `mcp`
// flow step and agent turns through ConnectorTools, so the gateway, approvals (D-170), ledger and
// budgets work as for an MCP tool or a HubSpot action (D-243). Failures are McpError with fixed
// copy: never Stripe's words or a value. Nothing on this path writes to the database.
//
// Creates send Stripe an Idempotency-Key derived from the side-effect key without its attempt
// (stripeCallRef), so a retried step gets the first attempt's payment link, invoice or refund
// back from Stripe instead of a second one; that is why repeating a call is safe.

import {
  contracts,
  type OrgId,
  schema,
  stripeActions,
  stripeConnections,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type FetchLike, runStripeAction, StripeError } from '@weir/integrations';
import { McpError, type McpErrorCode, type McpToolAnnotations } from '@weir/mcp-client';
import { STRIPE_ACTION_COPY, STRIPE_ACTION_DEFINITIONS, stripeKeyPurpose } from '@weir/schemas';
import { type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import {
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorTools,
  meetsApprovalTier,
  NO_TOOL_POLICY,
  type ResolvedStripeAction,
  type ToolTenant,
} from './tool-types';

const { policies } = schema;
const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/**
 * What the step and the agent turn know of an action: lookups only read (test runs may call
 * them); the others change data in Stripe, never delete, and are safe to repeat.
 */
const annotationsOf = (readOnly: boolean): McpToolAnnotations => ({
  readOnlyHint: readOnly,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

export interface StripeActionToolsOptions {
  vault: Vault;
  fetch?: FetchLike;
  /** Tests only: a fake Stripe. */
  baseUrl?: string;
}

function mcpErrorOf(
  error: unknown,
  tool: ResolvedStripeAction,
  timedOut: boolean,
): McpError | null {
  const fixed = (
    code: McpErrorCode,
    message: string,
    retryable: boolean,
    extra: { status?: number | null; maybeApplied?: boolean } = {},
  ) =>
    new McpError(code, message, {
      // Repeats are safe (Stripe's idempotency keys), so a call that may have applied may retry.
      retryable,
      maybeApplied: extra.maybeApplied ?? false,
      ...(extra.status ? { status: extra.status } : {}),
      cause: error,
    });
  if (error instanceof StripeError) {
    const { status } = error;
    switch (error.code) {
      case 'unauthorized':
      case 'permission':
        return fixed('auth', error.message, false, { status });
      case 'rate_limited':
        return fixed('http_status', error.message, true, { status: 429 });
      case 'unavailable':
        return fixed('network', error.message, true, { status, maybeApplied: error.maybeApplied });
      default:
        return fixed('tool_error', error.message, false, { status });
    }
  }
  if (error instanceof VaultError) {
    if (error.code === 'vault_unavailable') return null;
    return fixed('auth', STRIPE_ACTION_COPY.unreadable(tool.connectionName), false);
  }
  if (timedOut) {
    return fixed('timeout', STRIPE_ACTION_COPY.unavailable, true, { maybeApplied: true });
  }
  return null;
}

/** Stripe actions behind connector contracts (D-350). */
export function storedStripeActions(options: StripeActionToolsOptions): {
  resolve(tenant: ToolTenant, contractName: string): Promise<ResolvedStripeAction | null>;
  call: (
    tool: ResolvedStripeAction,
    args: Record<string, unknown>,
    callOptions: Parameters<ConnectorTools['call']>[2],
  ) => Promise<Record<string, unknown>>;
} {
  return {
    async resolve(tenant, contractName) {
      const [row] = await withTenant(
        {
          orgId: tenant.orgId as OrgId,
          workspaceIds: [tenant.workspaceId as WorkspaceId],
          actor: ENGINE_ACTOR,
        },
        (tx) =>
          tx
            .select({
              connectionId: stripeConnections.id,
              connectionName: stripeConnections.name,
              keyEnc: stripeConnections.keyEnc,
              action: stripeActions.action,
              requireApproval: stripeActions.requireApproval,
              contractName: contracts.name,
              risk: contracts.risk,
              approvalTier: policies.approvalTier,
            })
            .from(contracts)
            .innerJoin(stripeActions, eq(stripeActions.contractId, contracts.id))
            .innerJoin(stripeConnections, eq(stripeConnections.id, stripeActions.connectionId))
            .leftJoin(policies, eq(policies.workspaceId, contracts.workspaceId))
            .where(
              and(
                eq(contracts.workspaceId, tenant.workspaceId as WorkspaceId),
                eq(contracts.name, contractName),
                eq(contracts.status, 'active'),
                eq(stripeActions.enabled, true),
              ),
            ),
      );
      if (!row) return null;
      return {
        kind: 'stripe',
        connectionId: row.connectionId,
        connectionName: row.connectionName,
        tool: row.action,
        action: row.action,
        contractName: row.contractName,
        annotations: annotationsOf(STRIPE_ACTION_DEFINITIONS[row.action].readOnly),
        requireApproval: row.requireApproval,
        needsApproval: row.requireApproval || meetsApprovalTier(row.risk, row.approvalTier),
        policy: NO_TOOL_POLICY,
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
        keyEnc: row.keyEnc,
      };
    },

    async call(tool, args, { idempotencyKey, signal }) {
      const timeout = AbortSignal.timeout(CONNECTOR_CALL_TIMEOUT_MS);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        const key = await options.vault.decrypt(
          { orgId: tool.orgId, purpose: stripeKeyPurpose(tool.connectionId) },
          tool.keyEnc,
        );
        return await runStripeAction(
          key,
          tool.action,
          args,
          { idempotencyKey },
          {
            signal: combined,
            ...(options.fetch ? { fetch: options.fetch } : {}),
            ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
          },
        );
      } catch (error) {
        if (signal.aborted && !(error instanceof McpError)) {
          // The job was cancelled; the call may have reached Stripe (repeats are safe).
          throw new McpError('aborted', STRIPE_ACTION_COPY.unavailable, {
            retryable: true,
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
