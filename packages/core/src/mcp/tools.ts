// The workspace MCP server's tools (SPEC FR-33, FR-111, D-41, D-164, D-193). `tools/list` returns
// the active contracts the API key may call, each as its FR-33 tool definition (name = contract
// name with dots replaced by underscores, title and annotations from the contract, description =
// the summary line plus what a call returns, input schema = the live version's JSON Schema).
// Connector contracts (D-167) are listed too, described as asynchronous requests. `tools/call` maps a tool name back through this same list, so a
// caller can only reach what it was shown; the gateway's Permission check re-checks the key.
// An MCP client a person authorised through OAuth (D-265) sees every active contract of its
// workspace: the person may create keys that call all of them.

import {
  apiKeys,
  contracts,
  contractVersions,
  mcpConnections,
  mcpTools,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  CONTRACT_LIMITS,
  type ContractJsonSchema,
  type ContractMcpTool,
  type ContractRisk,
  contractMcpTool,
  Forbidden,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq } from 'drizzle-orm';
import { type AuthenticatedApiKey, apiKeyRequestContext } from '../api-keys/authenticate';
import { type AuthenticatedMcpGrant, mcpOAuthRequestContext } from '../mcp-oauth/authenticate';

/** One listed tool and the contract it calls. */
export interface McpToolEntry {
  contractName: string;
  tool: ContractMcpTool;
}

/** What tools are built from: an active contract's live version. */
export interface McpToolSource {
  name: string;
  title: string;
  description: string;
  jsonSchema: ContractJsonSchema;
  risk: ContractRisk;
  /** The connection's name, for a connector contract (D-167). */
  connection?: string | null;
}

/**
 * The tools for these active contracts under a key's D-41 allow-list (null = every active
 * contract), ordered by contract name. Two contract names can map to one tool name
 * (`a.b_c` and `a_b.c`); MCP tool names must be unique, so the first by contract name wins and the
 * other is not exposed (D-164).
 */
export function mcpToolsFor(
  sources: readonly McpToolSource[],
  allowList: readonly string[] | null,
): McpToolEntry[] {
  const allowed = allowList === null ? null : new Set(allowList);
  const seen = new Set<string>();
  const entries: McpToolEntry[] = [];
  for (const source of [...sources].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (allowed !== null && !allowed.has(source.name)) continue;
    const tool = contractMcpTool(source);
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    entries.push({ contractName: source.name, tool });
  }
  return entries;
}

/** The entry a `tools/call` names, or null when the key was not shown such a tool. */
export function findMcpTool(entries: readonly McpToolEntry[], toolName: string) {
  return entries.find((entry) => entry.tool.name === toolName) ?? null;
}

/**
 * The MCP tools this key may call. The key needs `contracts:call` (checked again here, defence in
 * depth); deprecated contracts are never listed (D-41).
 */
export async function listMcpToolsForKey(key: AuthenticatedApiKey): Promise<McpToolEntry[]> {
  if (!key.scopes.includes('contracts:call')) {
    throw new Forbidden('This API key does not have the contracts:call scope.');
  }
  const { tenant } = apiKeyRequestContext(key, 'mcp');
  return span('mcp.tools.list', { orgId: key.orgId, workspaceId: key.workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [row] = await tx
        .select({ contractNames: apiKeys.contractNames })
        .from(apiKeys)
        .where(and(eq(apiKeys.id, key.id), eq(apiKeys.workspaceId, key.workspaceId)));
      if (!row) return [];
      const sources = await activeContractSources(tx, key.workspaceId);
      return mcpToolsFor(sources, row.contractNames);
    }),
  );
}

/** The active contracts of a workspace with their live versions, ordered by name. */
async function activeContractSources(tx: Tx, workspaceId: WorkspaceId): Promise<McpToolSource[]> {
  const sources = await tx
    .select({
      name: contracts.name,
      title: contractVersions.title,
      description: contractVersions.description,
      jsonSchema: contractVersions.jsonSchema,
      risk: contracts.risk,
      connection: mcpConnections.name,
    })
    .from(contracts)
    .innerJoin(
      contractVersions,
      and(
        eq(contractVersions.contractId, contracts.id),
        eq(contractVersions.version, contracts.currentVersion),
      ),
    )
    .leftJoin(
      mcpTools,
      and(eq(mcpTools.contractId, contracts.id), eq(mcpTools.workspaceId, contracts.workspaceId)),
    )
    .leftJoin(
      mcpConnections,
      and(
        eq(mcpConnections.id, mcpTools.connectionId),
        eq(mcpConnections.workspaceId, mcpTools.workspaceId),
      ),
    )
    .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.status, 'active')))
    .orderBy(asc(contracts.name))
    .limit(CONTRACT_LIMITS.listMax);
  return sources.map((s) => ({ ...s, jsonSchema: s.jsonSchema as unknown as ContractJsonSchema }));
}

/**
 * The MCP tools an MCP client authorised through OAuth may call (D-265): every active contract of
 * the grant's workspace. The grant needs `contracts:call` (checked again here, defence in depth).
 */
export async function listMcpToolsForGrant(grant: AuthenticatedMcpGrant): Promise<McpToolEntry[]> {
  if (!grant.scopes.includes('contracts:call')) {
    throw new Forbidden('This MCP client was not given the contracts:call scope.');
  }
  const { tenant } = mcpOAuthRequestContext(grant);
  return span('mcp.tools.list', { orgId: grant.orgId, workspaceId: grant.workspaceId }, () =>
    withTenant(tenant, async (tx) =>
      mcpToolsFor(await activeContractSources(tx, grant.workspaceId), null),
    ),
  );
}
