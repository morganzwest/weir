// Connector tools (T7.10, outbound MCP connectors): finds the enabled MCP tool behind a connector
// contract and calls it. Shared by the `mcp` flow step and agent turns. Read-only for the database
// (the engine never writes connections); credentials are opened with the vault for exactly this
// connection and handed to the MCP client only: never logged, stored or returned. D-243: HubSpot
// CRM actions are connector tools too (hubspot-actions.ts); a contract is looked up as an MCP
// tool first, then as a HubSpot action. HubSpot actions have no tool policy.
//
// Tool policies (D-223 to D-227) apply here, in this order: locked arguments override what the
// caller sent; a read-only tool with a cache time answers a repeated call from the in-memory cache
// without calling the server; call limits take a token per minute and per day (a spent limit
// refuses the call); the result is redacted by the "Everyone" rules before anyone sees it, so run
// step outputs, the ledger's result hash, the cache and the agent all get the redacted result.
// "Agent only" rules are applied by `agentView` where the agent turn builds the model's text.
//
// OAuth (sign in, D-301): the access token is refreshed when it has expired or the server answers
// 401, once per connection at a time, and the new tokens are saved by the engine's OAuth store in
// its own short transaction (never in run state). A `notifications/tools/list_changed` the server
// sends while a tool is called queues a re-sync of the connection (D-303), at most one at a time.

import {
  contracts,
  jobQueue,
  mcpConnections,
  mcpTools,
  type OrgId,
  redactionKeys,
  schema,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type FetchLike,
  type HubspotOAuthClient,
  hubspotOAuthClientFromEnv,
} from '@weir/integrations';
import {
  applyPlan,
  callMcpTool,
  compileRedaction,
  createMcpOAuthTokenSource,
  createMcpTransport,
  isMcpError,
  isRepeatSafe,
  type McpAuth,
  McpError,
  type McpOAuthState,
  type McpToolAnnotations,
  type McpTransport,
  mcpAllowPrivateFromEnv,
  mcpOAuthStateOf,
  normaliseToolResult,
  type RedactionHasher,
  redactionHasher,
  redactionUsesHash,
  storedMcpOAuthTokens,
  unavailableHasher,
} from '@weir/mcp-client';
import {
  MCP_TOOL_POLICY_COPY,
  type McpSyncConnectionJob,
  mcpConnectionSecretPurpose,
  mcpCredentialsSchema,
  QUEUE_NAMES,
  readMcpToolPolicy,
  redactionKeySecretPurpose,
} from '@weir/schemas';
import { type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { engineVaultFromEnv } from '../connection-store';
import { storedAircallActions } from './aircall-actions';
import { type CallLimiter, postgresCallLimiter } from './call-limits';
import { storedHubspotActions } from './hubspot-actions';
import { engineOAuthStore } from './oauth-store';
import { storedStripeActions } from './stripe-actions';
import { createToolResultCache, type ToolResultCache, toolCacheKey } from './tool-cache';
import {
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorCallResult,
  type ConnectorTools,
  meetsApprovalTier,
  type ResolvedConnectorTool,
  type ResolvedMcpTool,
  type ResolvedToolPolicy,
  type ToolTenant,
} from './tool-types';

const { policies } = schema;

export {
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorCallResult,
  type ConnectorTools,
  type ResolvedConnectorTool,
  type ResolvedToolPolicy,
} from './tool-types';

export const CONNECTOR_TOOL_COPY = {
  notEnabled: (contract: string) =>
    `${contract} is no longer an enabled connector tool. Enable it in Developers > Connections.`,
  unavailable: "The connection's credentials can't be read right now.",
  unreadable: (name: string) =>
    `The credentials of the ${name} connection can't be opened. Ask an admin to enter them again.`,
  timeout: 'The MCP server did not answer in time.',
} as const;

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/**
 * Failure to find, open or call a connector tool before it reaches the server. Messages name no
 * secret and no value. `code` is `call_limit` when a call limit is spent (D-227).
 */
export class ConnectorToolError extends Error {
  override readonly name = 'ConnectorToolError';
  readonly retryable: boolean;
  readonly code: 'call_limit' | undefined;

  constructor(
    message: string,
    options: { retryable: boolean; cause?: unknown; code?: 'call_limit' },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.retryable = options.retryable;
    this.code = options.code;
  }
}

export interface ConnectorToolsOptions {
  vault: Vault;
  transport?: McpTransport;
  /** WEIR_MCP_ALLOW_PRIVATE (development only). */
  allowPrivate?: boolean;
  /** Read-only results (D-226); default one cache shared by the engine process. */
  cache?: ToolResultCache;
  /** Call limits (D-227); default the gateway's token buckets. */
  limiter?: CallLimiter;
  /**
   * The server said its tools changed (D-303); default queues `mcp.sync_connection` for the
   * connection (at most one queued per connection). Best effort: never fails the call.
   */
  onToolsListChanged?: (target: McpSyncConnectionJob) => Promise<void> | void;
  now?: () => number;
  /** D-243: HubSpot CRM actions (the app renews OAuth tokens; tests point at a fake HubSpot). */
  hubspot?: {
    oauth: HubspotOAuthClient | null;
    fetch?: FetchLike;
    baseUrl?: string;
    oauthBaseUrl?: string;
  };
  /** D-350: Stripe actions (tests point at a fake Stripe). */
  stripe?: {
    fetch?: FetchLike;
    baseUrl?: string;
  };
  /** D-351: Aircall actions (tests point at a fake Aircall). */
  aircall?: {
    fetch?: FetchLike;
    baseUrl?: string;
  };
}

/** Queues a re-sync of the connection, in its own short transaction (D-303). */
async function queueToolsChangedSync(target: McpSyncConnectionJob): Promise<void> {
  await withTenant(
    {
      orgId: target.orgId as OrgId,
      workspaceIds: [target.workspaceId as WorkspaceId],
      actor: ENGINE_ACTOR,
    },
    (tx) =>
      jobQueue.send(tx, QUEUE_NAMES.mcpSyncConnection, target, {
        singletonKey: target.connectionId,
      }),
  );
}

/** One cache per engine process, shared by agent turns and flow steps. */
const sharedCache = createToolResultCache();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The tool result as the model may read it: the "Agent only" rules applied on top of the
 * "Everyone" result (D-223, D-211). Run step outputs keep what `call` returned.
 */
export function agentView(
  tool: Pick<ResolvedConnectorTool, 'policy'>,
  output: Record<string, unknown>,
): { output: Record<string, unknown>; redaction: ConnectorCallResult['redaction'] } {
  const plan = tool.policy.redaction.agent;
  const applied = applyPlan(plan, output);
  return {
    output: applied.output,
    redaction: plan ? { rulesHash: plan.rulesHash, count: applied.count } : null,
  };
}

/** The workspace's redaction hasher (D-223); without a key, hashed values are hidden. */
async function workspaceHasher(vault: Vault, tenant: ToolTenant): Promise<RedactionHasher> {
  const [row] = await withTenant(
    { orgId: tenant.orgId, workspaceIds: [tenant.workspaceId], actor: ENGINE_ACTOR },
    (tx) =>
      tx
        .select({ keyEnc: redactionKeys.keyEnc })
        .from(redactionKeys)
        .where(eq(redactionKeys.workspaceId, tenant.workspaceId)),
  );
  // Core creates the key when a policy that hashes is saved; failing closed if it is missing.
  if (!row) return unavailableHasher;
  const plain = await vault.decrypt(
    { orgId: tenant.orgId, purpose: redactionKeySecretPurpose(tenant.workspaceId) },
    row.keyEnc,
  );
  return redactionHasher(Uint8Array.from(Buffer.from(plain, 'base64url')));
}

/** The policy of a tool, ready to apply; throws for one that cannot be read (fails closed). */
async function preparePolicy(
  vault: Vault,
  tenant: ToolTenant,
  row: { policy: unknown; inputSchema: Record<string, unknown>; annotations: unknown },
): Promise<ResolvedToolPolicy> {
  const policy = readMcpToolPolicy(row.policy);
  if (!policy) {
    throw new ConnectorToolError(MCP_TOOL_POLICY_COPY.unreadable, {
      retryable: false,
    });
  }
  const properties = isRecord(row.inputSchema.properties) ? row.inputSchema.properties : {};
  const locks = Object.fromEntries(
    Object.entries(policy.locks ?? {}).filter(([name]) => Object.hasOwn(properties, name)),
  );
  const readOnly = isRecord(row.annotations) && row.annotations.readOnlyHint === true;
  let hash: RedactionHasher = unavailableHasher;
  if (redactionUsesHash(policy.redaction)) {
    try {
      hash = await workspaceHasher(vault, tenant);
    } catch (error) {
      if (error instanceof VaultError && error.code === 'vault_unavailable') {
        throw new ConnectorToolError(CONNECTOR_TOOL_COPY.unavailable, {
          retryable: true,
          cause: error,
        });
      }
      // A key that cannot be opened hides hashed values rather than showing them.
      hash = unavailableHasher;
    }
  }
  return {
    locks,
    cacheSeconds: readOnly && policy.cacheSeconds ? policy.cacheSeconds : null,
    limits:
      policy.limits && (policy.limits.perMinute || policy.limits.perDay) ? policy.limits : null,
    redaction: compileRedaction(policy.redaction, hash),
  };
}

/**
 * Connector tools from `mcp_tools`, then D-243 HubSpot actions from `hubspot_actions`, then
 * D-350 Stripe actions from `stripe_actions`, then D-351 Aircall actions from `aircall_actions`;
 * credentials opened with `vault`.
 */
export function storedConnectorTools(options: ConnectorToolsOptions): ConnectorTools {
  const mcp = storedMcpTools(options);
  const hubspot = storedHubspotActions({
    vault: options.vault,
    oauth: options.hubspot?.oauth ?? null,
    ...(options.hubspot?.fetch ? { fetch: options.hubspot.fetch } : {}),
    ...(options.hubspot?.baseUrl ? { baseUrl: options.hubspot.baseUrl } : {}),
    ...(options.hubspot?.oauthBaseUrl ? { oauthBaseUrl: options.hubspot.oauthBaseUrl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const stripe = storedStripeActions({
    vault: options.vault,
    ...(options.stripe?.fetch ? { fetch: options.stripe.fetch } : {}),
    ...(options.stripe?.baseUrl ? { baseUrl: options.stripe.baseUrl } : {}),
  });
  const aircall = storedAircallActions({
    vault: options.vault,
    ...(options.aircall?.fetch ? { fetch: options.aircall.fetch } : {}),
    ...(options.aircall?.baseUrl ? { baseUrl: options.aircall.baseUrl } : {}),
  });
  return {
    async resolve(tenant, contractName) {
      return (
        (await mcp.resolve(tenant, contractName)) ??
        (await hubspot.resolve(tenant, contractName)) ??
        (await stripe.resolve(tenant, contractName)) ??
        aircall.resolve(tenant, contractName)
      );
    },
    async call(tool, args, callOptions) {
      if (tool.kind === 'mcp') return mcp.call(tool, args, callOptions);
      if (tool.kind === 'stripe') {
        return {
          output: await stripe.call(tool, args, callOptions),
          cached: false,
          redaction: null,
        };
      }
      if (tool.kind === 'aircall') {
        return {
          output: await aircall.call(tool, args, callOptions),
          cached: false,
          redaction: null,
        };
      }
      return {
        output: await hubspot.call(tool, args, callOptions),
        cached: false,
        redaction: null,
      };
    },
  };
}

/** MCP tools from `mcp_tools` with their policies (D-223 to D-227). */
function storedMcpTools(options: ConnectorToolsOptions): {
  resolve(tenant: ToolTenant, contractName: string): Promise<ResolvedMcpTool | null>;
  call(
    tool: ResolvedMcpTool,
    args: Record<string, unknown>,
    options: Parameters<ConnectorTools['call']>[2],
  ): Promise<ConnectorCallResult>;
} {
  const allowPrivate = options.allowPrivate ?? false;
  const transport = options.transport ?? createMcpTransport({ allowPrivate });
  const cache = options.cache ?? sharedCache;
  const limiter = options.limiter ?? postgresCallLimiter();
  return {
    async resolve(tenant, contractName) {
      const [row] = await withTenant(
        { orgId: tenant.orgId, workspaceIds: [tenant.workspaceId], actor: ENGINE_ACTOR },
        (tx) =>
          tx
            .select({
              connectionId: mcpConnections.id,
              connectionName: mcpConnections.name,
              url: mcpConnections.url,
              configEnc: mcpConnections.configEnc,
              tool: mcpTools.name,
              annotations: mcpTools.annotations,
              inputSchema: mcpTools.inputSchema,
              policy: mcpTools.policy,
              requireApproval: mcpTools.requireApproval,
              contractId: contracts.id,
              contractName: contracts.name,
              risk: contracts.risk,
              approvalTier: policies.approvalTier,
            })
            .from(contracts)
            .innerJoin(mcpTools, eq(mcpTools.contractId, contracts.id))
            .leftJoin(policies, eq(policies.workspaceId, contracts.workspaceId))
            .innerJoin(mcpConnections, eq(mcpConnections.id, mcpTools.connectionId))
            .where(
              and(
                eq(contracts.workspaceId, tenant.workspaceId),
                eq(contracts.name, contractName),
                eq(contracts.status, 'active'),
                eq(mcpTools.enabled, true),
              ),
            ),
      );
      if (!row) return null;
      let auth: McpAuth;
      let oauth: McpOAuthState | undefined;
      try {
        const plain = await options.vault.decrypt(
          { orgId: tenant.orgId, purpose: mcpConnectionSecretPurpose(row.connectionId) },
          row.configEnc,
        );
        const credentials = mcpCredentialsSchema.parse(JSON.parse(plain));
        if (credentials.kind === 'oauth_authorization_code') {
          oauth = mcpOAuthStateOf(credentials);
          // `call` swaps in a token source that refreshes with the caller's clock.
          auth = { kind: credentials.kind, tokens: storedMcpOAuthTokens(oauth.grant) };
        } else {
          auth =
            credentials.kind === 'oauth_client_credentials'
              ? {
                  kind: credentials.kind,
                  tokenUrl: credentials.tokenUrl,
                  clientId: credentials.clientId,
                  clientSecret: credentials.clientSecret,
                  ...(credentials.scope ? { scope: credentials.scope } : {}),
                }
              : credentials;
        }
      } catch (error) {
        if (error instanceof VaultError && error.code === 'vault_unavailable') {
          throw new ConnectorToolError(CONNECTOR_TOOL_COPY.unavailable, {
            retryable: true,
            cause: error,
          });
        }
        throw new ConnectorToolError(CONNECTOR_TOOL_COPY.unreadable(row.connectionName), {
          retryable: false,
          cause: error instanceof VaultError ? error : undefined,
        });
      }
      const policy = await preparePolicy(options.vault, tenant, row);
      return {
        kind: 'mcp',
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
        connectionId: row.connectionId,
        connectionName: row.connectionName,
        url: row.url,
        auth,
        ...(oauth ? { oauth } : {}),
        tool: row.tool,
        contractId: row.contractId,
        contractName: row.contractName,
        annotations: row.annotations as McpToolAnnotations,
        requireApproval: row.requireApproval,
        needsApproval: row.requireApproval || meetsApprovalTier(row.risk, row.approvalTier),
        policy,
      };
    },

    async call(tool, given, { idempotencyKey, signal, now }) {
      const { policy } = tool;
      // D-225: locked arguments override whatever the agent or the flow step supplied.
      const args = { ...given, ...policy.locks };
      const everyone = policy.redaction.everyone;
      const rulesHash = everyone?.rulesHash ?? null;
      const cacheKey =
        policy.cacheSeconds === null
          ? null
          : toolCacheKey({
              workspaceId: tool.workspaceId,
              contractId: tool.contractId,
              rulesHash,
              args,
            });
      if (cacheKey !== null) {
        const hit = cache.get(cacheKey, now());
        if (hit) {
          return {
            output: structuredClone(hit.output),
            cached: true,
            redaction: rulesHash === null ? null : { rulesHash, count: hit.redactions },
          };
        }
      }
      if (policy.limits) {
        const verdict = await limiter.take(
          { orgId: tool.orgId, workspaceId: tool.workspaceId },
          tool.contractId,
          policy.limits,
          new Date(now()),
        );
        if (!verdict.ok) {
          throw new ConnectorToolError(MCP_TOOL_POLICY_COPY.callLimit(tool.contractName), {
            retryable: true,
            code: 'call_limit',
          });
        }
      }
      const timeout = AbortSignal.timeout(CONNECTOR_CALL_TIMEOUT_MS);
      const combined = AbortSignal.any([signal, timeout]);
      const auth: McpAuth = tool.oauth
        ? {
            kind: 'oauth_authorization_code',
            tokens: createMcpOAuthTokenSource({
              key: tool.connectionId,
              state: tool.oauth,
              store: engineOAuthStore({
                orgId: tool.orgId,
                workspaceId: tool.workspaceId,
                connectionId: tool.connectionId,
                vault: options.vault,
              }),
              transport,
              allowPrivate,
              now,
            }),
          }
        : tool.auth;
      const toolsChanged = () => {
        const target: McpSyncConnectionJob = {
          orgId: tool.orgId,
          workspaceId: tool.workspaceId,
          connectionId: tool.connectionId,
          trigger: 'tools_changed',
        };
        // Best effort: the next scheduled sync catches anything a lost notice missed.
        Promise.resolve()
          .then(() => (options.onToolsListChanged ?? queueToolsChangedSync)(target))
          .catch(() => undefined);
      };
      try {
        const result = await callMcpTool(
          { url: tool.url, auth },
          // The token cache is scoped to the connection; expiry follows the injected clock.
          { transport, tokenScope: tool.connectionId, now, onToolsListChanged: toolsChanged },
          { name: tool.tool, args, idempotencyKey, signal: combined },
        );
        const redacted = applyPlan(everyone, normaliseToolResult(tool.tool, result));
        if (cacheKey !== null && policy.cacheSeconds !== null) {
          cache.set(
            cacheKey,
            { output: structuredClone(redacted.output), redactions: redacted.count },
            policy.cacheSeconds * 1000,
            now(),
          );
        }
        return {
          output: redacted.output,
          cached: false,
          redaction: rulesHash === null ? null : { rulesHash, count: redacted.count },
        };
      } catch (error) {
        if (!isMcpError(error)) throw error;
        // A call that may have reached the server is repeated only when the tool says repeats
        // are safe (read-only or idempotent); the side-effect key goes with every repeat.
        const retryable =
          error.retryable && (!error.maybeApplied || isRepeatSafe(tool.annotations));
        const message =
          error.code === 'aborted' && timeout.aborted ? CONNECTOR_TOOL_COPY.timeout : error.message;
        throw new McpError(error.code, message, {
          retryable,
          maybeApplied: error.maybeApplied,
          ...(error.status === undefined ? {} : { status: error.status }),
          cause: error,
        });
      }
    },
  };
}

/** Connector tools opened with the engine's vault and the environment's development flag. */
export function connectorToolsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConnectorTools {
  return storedConnectorTools({
    vault: engineVaultFromEnv(env),
    allowPrivate: mcpAllowPrivateFromEnv(env),
    hubspot: { oauth: hubspotOAuthClientFromEnv(env) },
  });
}
