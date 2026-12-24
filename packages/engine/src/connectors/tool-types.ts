// Connector tool types shared by MCP tools (mcp-tools.ts), HubSpot CRM actions
// (hubspot-actions.ts), Stripe actions (stripe-actions.ts) and Aircall actions
// (aircall-actions.ts), kept apart so none imports another (D-243, D-350, D-351).

import type { OrgId, WorkspaceId } from '@weir/db';
import type {
  CompiledRedaction,
  McpAuth,
  McpOAuthState,
  McpToolAnnotations,
} from '@weir/mcp-client';
import {
  type AircallActionName,
  CONTRACT_RISK_RANK,
  type ContractRisk,
  type HubspotActionName,
  type StripeActionName,
} from '@weir/schemas';
import type { CallLimits } from './call-limits';

/** A tool's policy, ready to apply (D-223 to D-227). */
export interface ResolvedToolPolicy {
  /** Locked arguments the tool still lists, merged over what the caller sent. */
  locks: Record<string, unknown>;
  /** Read-only tools only: seconds a result is reused; null for no caching. */
  cacheSeconds: number | null;
  limits: CallLimits | null;
  /** "Everyone" and "Agent only" plans, keyed with the workspace's redaction key. */
  redaction: CompiledRedaction;
}

interface ResolvedToolBase {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: string;
  connectionName: string;
  /** The tool's name on the server (a HubSpot action's name). */
  tool: string;
  contractName: string;
  annotations: McpToolAnnotations;
  /** The tool's own "Require approval" switch. */
  requireApproval: boolean;
  /**
   * Whether an agent's call must wait for a person (D-170): the switch is on, or the contract's
   * risk is at or above the workspace approval tier (FR-34), as for a flow.
   */
  needsApproval: boolean;
  /** Its policy; a HubSpot action has none (NO_TOOL_POLICY). */
  policy: ResolvedToolPolicy;
}

/** An enabled MCP tool, ready to call. `auth` holds secrets: never log or return it. */
export interface ResolvedMcpTool extends ResolvedToolBase {
  kind: 'mcp';
  url: string;
  auth: McpAuth;
  /**
   * OAuth (sign in) only: the client and tokens as stored, so `call` can refresh them with the
   * caller's clock (D-301). Secrets: never log or return it.
   */
  oauth?: McpOAuthState;
  contractId: string;
}

/** D-243: an enabled HubSpot CRM action (credentials are opened only when it is called). */
export interface ResolvedHubspotAction extends ResolvedToolBase {
  kind: 'hubspot';
  action: HubspotActionName;
  portalId: string;
  uiDomain: string;
}

/**
 * D-350: an enabled Stripe action. `keyEnc` is the sealed key, opened only when it is called:
 * never log or return it.
 */
export interface ResolvedStripeAction extends ResolvedToolBase {
  kind: 'stripe';
  action: StripeActionName;
  keyEnc: string;
}

/** D-351: an enabled Aircall action (credentials are opened only when it is called). */
export interface ResolvedAircallAction extends ResolvedToolBase {
  kind: 'aircall';
  action: AircallActionName;
}

/** An enabled connector tool, ready to call. */
export type ResolvedConnectorTool =
  | ResolvedMcpTool
  | ResolvedHubspotAction
  | ResolvedStripeAction
  | ResolvedAircallAction;

/** The policy of a tool without one: no locks, cache, limits or redaction (D-243). */
export const NO_TOOL_POLICY: ResolvedToolPolicy = {
  locks: {},
  cacheSeconds: null,
  limits: null,
  redaction: { everyone: null, agent: null },
};

/** What a call returned, and how. */
export interface ConnectorCallResult {
  /** The result after the "Everyone" redaction. */
  output: Record<string, unknown>;
  /** Answered from the cache: the server was not called (D-226). */
  cached: boolean;
  /** The "Everyone" rules applied (their hash) and how many values they changed; null for none. */
  redaction: { rulesHash: string; count: number } | null;
}

export interface ToolTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

export interface ConnectorTools {
  /** The enabled tool behind `contractName`, or null when there is none (not a connector). */
  resolve(tenant: ToolTenant, contractName: string): Promise<ResolvedConnectorTool | null>;
  /**
   * Calls the tool with `args` (locked arguments win) and the side-effect key; returns its result
   * as a JSON object, redacted for everyone, possibly from the cache. Throws McpError (fixed copy,
   * `retryable` adjusted for tools that are not safe to repeat), and ConnectorToolError
   * `call_limit` (retryable) when a call limit is spent.
   */
  call(
    tool: ResolvedConnectorTool,
    args: Record<string, unknown>,
    options: {
      idempotencyKey: string;
      signal: AbortSignal;
      /** The caller's injected clock, in epoch ms (OAuth expiry, cache, limits; golden rule 4). */
      now: () => number;
    },
  ): Promise<ConnectorCallResult>;
}

/** Longest one tool call may take (the transport's own limits are 10 s connect, 30 s answer). */
export const CONNECTOR_CALL_TIMEOUT_MS = 30_000;

/** FR-34: a contract at or above the workspace's approval tier (default high) needs a person. */
export function meetsApprovalTier(risk: ContractRisk, tier: string | null): boolean {
  const approvalTier: ContractRisk = tier === 'low' || tier === 'medium' ? tier : 'high';
  return CONTRACT_RISK_RANK[risk] >= CONTRACT_RISK_RANK[approvalTier];
}
