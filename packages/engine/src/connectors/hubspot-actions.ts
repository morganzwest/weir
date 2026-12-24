// HubSpot CRM actions as connector tools (D-243): finds the action that is on behind a connector
// contract and runs it against HubSpot with the connection's token. Shared by the `mcp` flow step
// and agent turns through ConnectorTools, so the gateway, approvals (D-170), ledger and budgets
// work as for an MCP tool. Failures are McpError with fixed copy: never HubSpot's words or a value.
//
// The token comes from the HubSpot token broker (D-242). The poller renews OAuth tokens ten
// minutes ahead, so a call nearly always finds a fresh one; when it does not (a paused
// connection, a token HubSpot refused), the broker renews it and saves the sealed tokens in its
// own transaction under the connection's lock: the one write on this path, and it touches only
// the connection's credential columns, never a step or run (D-242, as D-106 for adapters).

import {
  contracts,
  hubspotActions,
  hubspotConnections,
  hubspotCredentialStore,
  type OrgId,
  schema,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type FetchLike,
  HubspotActionError,
  HubspotAuthError,
  type HubspotOAuthClient,
  hubspotTokenBroker,
  IntegrationHttpError,
  runHubspotAction,
  withHubspotAccess,
} from '@weir/integrations';
import {
  isRepeatSafe,
  McpError,
  type McpErrorCode,
  type McpToolAnnotations,
} from '@weir/mcp-client';
import { HUBSPOT_ACTION_COPY, INTEGRATION_COPY } from '@weir/schemas';
import { type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import {
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorTools,
  meetsApprovalTier,
  NO_TOOL_POLICY,
  type ResolvedHubspotAction,
  type ToolTenant,
} from './tool-types';

const { policies } = schema;
const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/**
 * What the step and the agent turn know of an action: it changes data in HubSpot (so test runs
 * do not call it), never deletes, and repeating a call is safe (each create looks first).
 */
const HUBSPOT_ACTION_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export interface HubspotActionToolsOptions {
  vault: Vault;
  /** The HubSpot app, to renew OAuth tokens; null when it is not set up on this server. */
  oauth: HubspotOAuthClient | null;
  fetch?: FetchLike;
  /** Tests only: HubSpot's CRM and OAuth APIs. */
  baseUrl?: string;
  oauthBaseUrl?: string;
  now?: () => number;
}

function mcpErrorOf(
  error: unknown,
  tool: ResolvedHubspotAction,
  timedOut: boolean,
): McpError | null {
  const fixed = (
    code: McpErrorCode,
    message: string,
    retryable: boolean,
    extra: { status?: number | null; maybeApplied?: boolean } = {},
  ) =>
    new McpError(code, message, {
      // A call that may have reached HubSpot is repeated only because repeats are safe.
      retryable: retryable && (!extra.maybeApplied || isRepeatSafe(tool.annotations)),
      maybeApplied: extra.maybeApplied ?? false,
      ...(extra.status ? { status: extra.status } : {}),
      cause: error,
    });
  if (error instanceof HubspotActionError) {
    const { status } = error;
    switch (error.code) {
      case 'scope':
        return fixed('auth', error.message, false, { status });
      case 'rate_limited':
        return fixed('http_status', error.message, true, { status: 429 });
      case 'unavailable':
        return fixed('network', error.message, true, { status, maybeApplied: error.maybeApplied });
      case 'unauthorized':
        return fixed('auth', INTEGRATION_COPY.hubspot.tokenRefused, false, { status });
      default:
        return fixed('tool_error', error.message, false, { status });
    }
  }
  if (error instanceof HubspotAuthError) {
    if (error.reason === 'gone') {
      return fixed('auth', HUBSPOT_ACTION_COPY.unreadable(tool.connectionName), false);
    }
    return fixed(
      'auth',
      error.reason === 'refused'
        ? INTEGRATION_COPY.hubspot.oauthRefused
        : INTEGRATION_COPY.hubspot.oauthNotConfigured,
      false,
    );
  }
  if (error instanceof IntegrationHttpError) {
    if (error.code === 'unauthorized') {
      return fixed('auth', INTEGRATION_COPY.hubspot.tokenRefused, false, { status: error.status });
    }
    if (error.code === 'rate_limited') {
      return fixed('http_status', HUBSPOT_ACTION_COPY.rateLimited, true, { status: 429 });
    }
    return fixed('network', HUBSPOT_ACTION_COPY.unavailable, error.retryable, {
      status: error.status,
    });
  }
  if (error instanceof VaultError) {
    if (error.code === 'vault_unavailable') return null;
    return fixed('auth', HUBSPOT_ACTION_COPY.unreadable(tool.connectionName), false);
  }
  if (timedOut) {
    return fixed('timeout', HUBSPOT_ACTION_COPY.unavailable, true, { maybeApplied: true });
  }
  return null;
}

/** HubSpot CRM actions behind connector contracts (D-243). */
export function storedHubspotActions(options: HubspotActionToolsOptions): {
  resolve(tenant: ToolTenant, contractName: string): Promise<ResolvedHubspotAction | null>;
  call: (
    tool: ResolvedHubspotAction,
    args: Record<string, unknown>,
    callOptions: Parameters<ConnectorTools['call']>[2],
  ) => Promise<Record<string, unknown>>;
} {
  const store = hubspotCredentialStore(options.vault);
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
              connectionId: hubspotConnections.id,
              connectionName: hubspotConnections.name,
              portalId: hubspotConnections.portalId,
              uiDomain: hubspotConnections.uiDomain,
              action: hubspotActions.action,
              requireApproval: hubspotActions.requireApproval,
              contractName: contracts.name,
              risk: contracts.risk,
              approvalTier: policies.approvalTier,
            })
            .from(contracts)
            .innerJoin(hubspotActions, eq(hubspotActions.contractId, contracts.id))
            .innerJoin(hubspotConnections, eq(hubspotConnections.id, hubspotActions.connectionId))
            .leftJoin(policies, eq(policies.workspaceId, contracts.workspaceId))
            .where(
              and(
                eq(contracts.workspaceId, tenant.workspaceId as WorkspaceId),
                eq(contracts.name, contractName),
                eq(contracts.status, 'active'),
                eq(hubspotActions.enabled, true),
              ),
            ),
      );
      if (!row) return null;
      return {
        kind: 'hubspot',
        connectionId: row.connectionId,
        connectionName: row.connectionName,
        tool: row.action,
        action: row.action,
        contractName: row.contractName,
        annotations: HUBSPOT_ACTION_ANNOTATIONS,
        requireApproval: row.requireApproval,
        needsApproval: row.requireApproval || meetsApprovalTier(row.risk, row.approvalTier),
        policy: NO_TOOL_POLICY,
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
        portalId: row.portalId,
        uiDomain: row.uiDomain,
      };
    },

    async call(tool, args, { idempotencyKey, signal, now: callNow }) {
      const now = callNow ?? options.now;
      if (!now) throw new Error('A HubSpot action needs the caller’s clock.');
      const timeout = AbortSignal.timeout(CONNECTOR_CALL_TIMEOUT_MS);
      const combined = AbortSignal.any([signal, timeout]);
      const http = {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        signal: combined,
      };
      const broker = hubspotTokenBroker({
        store,
        oauth: options.oauth,
        now,
        ...http,
        ...(options.oauthBaseUrl ? { baseUrl: options.oauthBaseUrl } : {}),
      });
      try {
        return await withHubspotAccess(
          broker,
          { orgId: tool.orgId, workspaceId: tool.workspaceId, connectionId: tool.connectionId },
          (token) =>
            runHubspotAction(
              token,
              tool.action,
              args,
              {
                idempotencyKey,
                portalId: tool.portalId,
                uiDomain: tool.uiDomain,
                now: now(),
              },
              { ...http, ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}) },
            ),
        );
      } catch (error) {
        if (signal.aborted && !(error instanceof McpError)) {
          // The job was cancelled; the call may have reached HubSpot (repeats are safe).
          throw new McpError('aborted', HUBSPOT_ACTION_COPY.unavailable, {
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
