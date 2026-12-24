// Reading MCP connections (T7.10): the Developers > Connections view (never credentials), and the
// enabled connector tools the flow builder and the agent page offer. D-243: HubSpot CRM actions
// that are on are connector tools too, offered the same way; D-351: so are Aircall actions.

import {
  aircallActions,
  aircallConnections,
  contracts,
  hubspotActions,
  hubspotConnections,
  type McpConnectionId,
  mcpConnections,
  mcpTools,
  stripeActions,
  stripeConnections,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  connectorContractName,
  contractFieldsFromInputSchema,
  type McpToolAnnotations,
  riskFromAnnotations,
} from '@weir/mcp-client';
import {
  AIRCALL_ACTION_DEFINITIONS,
  aircallActionInputSchema,
  type ContractRisk,
  HUBSPOT_ACTION_DEFINITIONS,
  hubspotActionInputSchema,
  type McpConnectionView,
  type McpToolAnnotationsView,
  type McpToolPolicy,
  type McpToolView,
  NotFound,
  readMcpToolPolicy,
  STRIPE_ACTION_DEFINITIONS,
  stripeActionInputSchema,
  unlockedInputSchema,
} from '@weir/schemas';
import { and, asc, eq, inArray } from 'drizzle-orm';

type ConnectionRow = typeof mcpConnections.$inferSelect;
type ToolRow = typeof mcpTools.$inferSelect;

/** The arguments a policy locks (D-225). */
const lockedNames = (policy: McpToolPolicy | null): string[] => Object.keys(policy?.locks ?? {});

/**
 * The input schema a tool's contract and flow steps are made from: the server's, without the
 * locked arguments (D-225). An unreadable policy locks nothing here; the engine refuses to call
 * such a tool until its policy is saved again.
 */
export function contractInputSchema(tool: {
  inputSchema: Record<string, unknown>;
  policy: unknown;
}): Record<string, unknown> {
  return unlockedInputSchema(tool.inputSchema, lockedNames(readMcpToolPolicy(tool.policy)));
}

function annotationsOf(raw: Record<string, unknown>): McpToolAnnotationsView {
  const out: McpToolAnnotationsView = {};
  if (typeof raw.title === 'string') out.title = raw.title;
  for (const key of [
    'readOnlyHint',
    'destructiveHint',
    'idempotentHint',
    'openWorldHint',
  ] as const) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return out;
}

function toolView(prefix: string, row: ToolRow): McpToolView {
  const annotations = annotationsOf(row.annotations);
  const suggestedRisk = riskFromAnnotations(annotations as McpToolAnnotations);
  const policy = readMcpToolPolicy(row.policy);
  const mapped = contractFieldsFromInputSchema(contractInputSchema(row));
  return {
    connectionId: row.connectionId,
    name: row.name,
    title: row.title,
    description: row.description,
    inputSchema: row.inputSchema,
    outputSchema: row.outputSchema ?? null,
    annotations,
    available: row.available,
    enabled: row.enabled,
    contractName: connectorContractName(prefix, row.name),
    contractId: row.contractId,
    suggestedRisk,
    riskOverride: row.riskOverride,
    risk: row.riskOverride ?? suggestedRisk,
    requireApproval: row.requireApproval,
    problem: mapped.ok ? null : mapped.problem,
    policy: policy ?? {},
    policyUnreadable: policy === null,
  };
}

function connectionView(row: ConnectionRow, tools: readonly ToolRow[]): McpConnectionView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    prefix: row.prefix,
    url: row.url,
    authKind: row.authKind,
    status: row.status,
    serverName: row.serverName,
    serverVersion: row.serverVersion,
    protocolVersion: row.protocolVersion,
    lastTestedAt: row.lastTestedAt,
    lastError: row.lastError,
    signedInAt: row.signedInAt,
    createdAt: row.createdAt,
    tools: tools
      .filter((t) => t.connectionId === row.id)
      .map((t) => toolView(row.prefix, t))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

const assertWorkspace = (tenant: TenantCtx, workspaceId: WorkspaceId) => {
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
};

/** One connection with its tools, or null. Inside a transaction. */
export async function loadConnectionView(
  tx: Tx,
  workspaceId: WorkspaceId,
  id: McpConnectionId,
): Promise<McpConnectionView | null> {
  const [row] = await tx
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.workspaceId, workspaceId)));
  if (!row) return null;
  const tools = await tx.select().from(mcpTools).where(eq(mcpTools.connectionId, id));
  return connectionView(row, tools);
}

/** The workspace's MCP connections by name, for any member. Never includes credentials. */
export async function listMcpConnections(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
): Promise<McpConnectionView[]> {
  assertWorkspace(tenant, workspaceId);
  return withTenant(tenant, async (tx) => {
    const rows = await tx
      .select()
      .from(mcpConnections)
      .where(eq(mcpConnections.workspaceId, workspaceId))
      .orderBy(asc(mcpConnections.name), asc(mcpConnections.id));
    if (rows.length === 0) return [];
    const tools = await tx
      .select()
      .from(mcpTools)
      .where(
        inArray(
          mcpTools.connectionId,
          rows.map((r) => r.id),
        ),
      );
    return rows.map((row) => connectionView(row, tools));
  });
}

/** An enabled connector tool, as the builder palette and the agent page offer it. */
export interface ConnectorToolSummary {
  connectionId: string;
  connectionName: string;
  tool: string;
  title: string;
  description: string;
  /** D-305: the model-written summary of at most 10 words, once there is one (MCP tools only). */
  summary?: string;
  contractId: string;
  contractName: string;
  risk: ContractRisk;
  readOnly: boolean;
  requireApproval: boolean;
  /** The tool's arguments without the locked ones (D-225): what agents and flow steps set. */
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  /** Arguments an admin fixed (D-225): names only, never the values. */
  lockedArguments: string[];
}

/** Enabled tools with an active contract, by connection and tool name. Any member. */
export async function listConnectorTools(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
): Promise<ConnectorToolSummary[]> {
  assertWorkspace(tenant, workspaceId);
  const [rows, hubspot, stripe, aircall] = await withTenant(
    tenant,
    async (tx) =>
      [
        await tx
          .select({
            connectionId: mcpConnections.id,
            connectionName: mcpConnections.name,
            tool: mcpTools.name,
            title: mcpTools.title,
            description: mcpTools.description,
            summary: mcpTools.summary,
            annotations: mcpTools.annotations,
            requireApproval: mcpTools.requireApproval,
            inputSchema: mcpTools.inputSchema,
            outputSchema: mcpTools.outputSchema,
            policy: mcpTools.policy,
            contractId: contracts.id,
            contractName: contracts.name,
            risk: contracts.risk,
          })
          .from(mcpTools)
          .innerJoin(mcpConnections, eq(mcpConnections.id, mcpTools.connectionId))
          .innerJoin(contracts, eq(contracts.id, mcpTools.contractId))
          .where(
            and(
              eq(mcpTools.workspaceId, workspaceId),
              eq(mcpTools.enabled, true),
              eq(contracts.status, 'active'),
            ),
          )
          .orderBy(asc(mcpConnections.name), asc(mcpTools.name)),
        await tx
          .select({
            connectionId: hubspotConnections.id,
            connectionName: hubspotConnections.name,
            prefix: hubspotConnections.actionPrefix,
            action: hubspotActions.action,
            requireApproval: hubspotActions.requireApproval,
            contractId: contracts.id,
            contractName: contracts.name,
            risk: contracts.risk,
          })
          .from(hubspotActions)
          .innerJoin(hubspotConnections, eq(hubspotConnections.id, hubspotActions.connectionId))
          .innerJoin(contracts, eq(contracts.id, hubspotActions.contractId))
          .where(
            and(
              eq(hubspotActions.workspaceId, workspaceId),
              eq(hubspotActions.enabled, true),
              eq(contracts.status, 'active'),
            ),
          )
          .orderBy(asc(hubspotConnections.name), asc(hubspotActions.action)),
        // D-350: Stripe actions that are on.
        await tx
          .select({
            connectionId: stripeConnections.id,
            connectionName: stripeConnections.name,
            prefix: stripeConnections.actionPrefix,
            action: stripeActions.action,
            requireApproval: stripeActions.requireApproval,
            contractId: contracts.id,
            contractName: contracts.name,
            risk: contracts.risk,
          })
          .from(stripeActions)
          .innerJoin(stripeConnections, eq(stripeConnections.id, stripeActions.connectionId))
          .innerJoin(contracts, eq(contracts.id, stripeActions.contractId))
          .where(
            and(
              eq(stripeActions.workspaceId, workspaceId),
              eq(stripeActions.enabled, true),
              eq(contracts.status, 'active'),
            ),
          )
          .orderBy(asc(stripeConnections.name), asc(stripeActions.action)),
        // D-351: Aircall actions that are on.
        await tx
          .select({
            connectionId: aircallConnections.id,
            connectionName: aircallConnections.name,
            prefix: aircallConnections.actionPrefix,
            action: aircallActions.action,
            requireApproval: aircallActions.requireApproval,
            contractId: contracts.id,
            contractName: contracts.name,
            risk: contracts.risk,
          })
          .from(aircallActions)
          .innerJoin(aircallConnections, eq(aircallConnections.id, aircallActions.connectionId))
          .innerJoin(contracts, eq(contracts.id, aircallActions.contractId))
          .where(
            and(
              eq(aircallActions.workspaceId, workspaceId),
              eq(aircallActions.enabled, true),
              eq(contracts.status, 'active'),
            ),
          )
          .orderBy(asc(aircallConnections.name), asc(aircallActions.action)),
      ] as const,
  );
  const hubspotTools: ConnectorToolSummary[] = hubspot.flatMap((r) => {
    if (!r.prefix) return [];
    const definition = HUBSPOT_ACTION_DEFINITIONS[r.action];
    return [
      {
        connectionId: r.connectionId,
        connectionName: r.connectionName,
        tool: r.action,
        title: definition.title,
        description: definition.description,
        contractId: r.contractId,
        contractName: r.contractName,
        risk: r.risk,
        // CRM writes: never offered as read-only (agents' one-click grant skips them).
        readOnly: false,
        requireApproval: r.requireApproval,
        inputSchema: hubspotActionInputSchema(r.prefix, r.action) as unknown as Record<
          string,
          unknown
        >,
        outputSchema: definition.outputSchema,
        // HubSpot actions have no tool policy (D-243).
        lockedArguments: [],
      },
    ];
  });
  const aircallTools: ConnectorToolSummary[] = aircall.flatMap((r) => {
    if (!r.prefix) return [];
    const definition = AIRCALL_ACTION_DEFINITIONS[r.action];
    return [
      {
        connectionId: r.connectionId,
        connectionName: r.connectionName,
        tool: r.action,
        title: definition.title,
        description: definition.description,
        contractId: r.contractId,
        contractName: r.contractName,
        risk: r.risk,
        // Aircall writes: never offered as read-only.
        readOnly: false,
        requireApproval: r.requireApproval,
        inputSchema: aircallActionInputSchema(r.prefix, r.action) as unknown as Record<
          string,
          unknown
        >,
        outputSchema: definition.outputSchema,
        lockedArguments: [],
      },
    ];
  });
  const mcp: ConnectorToolSummary[] = rows.map((r) => ({
    connectionId: r.connectionId,
    connectionName: r.connectionName,
    tool: r.tool,
    title: r.title,
    description: r.description,
    ...(r.summary ? { summary: r.summary } : {}),
    contractId: r.contractId,
    contractName: r.contractName,
    risk: r.risk,
    readOnly: r.annotations.readOnlyHint === true,
    requireApproval: r.requireApproval,
    inputSchema: contractInputSchema(r),
    outputSchema: r.outputSchema ?? null,
    lockedArguments: lockedNames(readMcpToolPolicy(r.policy)),
  }));
  const stripeTools: ConnectorToolSummary[] = stripe.flatMap((r) => {
    if (!r.prefix) return [];
    const definition = STRIPE_ACTION_DEFINITIONS[r.action];
    return [
      {
        connectionId: r.connectionId,
        connectionName: r.connectionName,
        tool: r.action,
        title: definition.title,
        description: definition.description,
        contractId: r.contractId,
        contractName: r.contractName,
        risk: r.risk,
        // Lookups are read-only; payment links, invoices and refunds are not.
        readOnly: definition.readOnly,
        requireApproval: r.requireApproval,
        inputSchema: stripeActionInputSchema(r.prefix, r.action) as unknown as Record<
          string,
          unknown
        >,
        outputSchema: definition.outputSchema,
        // Stripe actions have no tool policy (as HubSpot's, D-243).
        lockedArguments: [],
      },
    ];
  });
  return [...mcp, ...hubspotTools, ...stripeTools, ...aircallTools];
}
