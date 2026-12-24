// The demo PMS MCP connection of the reference tenant (T7.10): Arvel Apartments connects to the
// stub PMS MCP server (packages/testing/src/pms-mcp-stub.ts, run by infra/demo/phase-7), with
// `pms.get_availability` (read-only, granted to the Guest Experience agent) and
// `pms.create_hold` (destructive: high risk, agents' calls wait for approval) enabled. The tools
// are stored as the stub lists them, so the seed needs no running server; "Test connection"
// refreshes them. The connection is marked connected to the stub's server (as its last test would
// leave it, D-200). Idempotent: an existing connection with the prefix is left alone.

import {
  type AgentId,
  type McpConnectionId,
  mcpConnections,
  mcpTools,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import {
  createMcpConnection,
  grantReadOnlyTools,
  type McpConnectionActor,
  updateMcpTool,
} from './manage';

export const DEMO_PMS_MCP = {
  name: 'Property management system',
  prefix: 'pms',
  defaultUrl: 'http://127.0.0.1:4319/mcp',
  token: 'demo-pms-mcp-token',
  /** The stub's `initialize` serverInfo (packages/testing/src/pms-mcp-stub.ts). */
  serverName: 'Stub PMS',
  serverVersion: '1.0.0',
} as const;

/** The stub's tools/list answer (kept equal to the stub by connectors.test.ts). */
export const DEMO_PMS_TOOLS = [
  {
    name: 'get_availability',
    title: 'Get availability',
    description: 'Lists the apartments free for every night between two dates.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', format: 'date', description: 'First night (YYYY-MM-DD)' },
        to: { type: 'string', format: 'date', description: 'Departure date (YYYY-MM-DD)' },
        guests: { type: 'integer', description: 'Number of guests' },
        building: {
          type: 'string',
          enum: ['Shoreditch', 'Old Street', 'Hoxton'],
          description: 'Only this building',
        },
      },
      required: ['from', 'to'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', format: 'date' },
        to: { type: 'string', format: 'date' },
        nights: { type: 'integer' },
        count: { type: 'integer' },
        units: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              unit: { type: 'string' },
              building: { type: 'string' },
              beds: { type: 'integer' },
              ratePence: { type: 'integer' },
            },
          },
        },
      },
      required: ['from', 'to', 'nights', 'count', 'units'],
    },
    annotations: { title: 'Get availability', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_hold',
    title: 'Create hold',
    description: 'Holds an apartment for the given dates for 30 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        unit: { type: 'string', description: 'Apartment, for example Hoxton 1.02' },
        from: { type: 'string', format: 'date' },
        to: { type: 'string', format: 'date' },
      },
      required: ['unit', 'from', 'to'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        holdId: { type: 'string' },
        unit: { type: 'string' },
        from: { type: 'string', format: 'date' },
        to: { type: 'string', format: 'date' },
        status: { type: 'string', enum: ['held'] },
      },
      required: ['holdId', 'unit', 'from', 'to', 'status'],
    },
    annotations: { title: 'Create hold', readOnlyHint: false, destructiveHint: true },
  },
] as const;

export interface SeededMcpConnection {
  connectionId: McpConnectionId;
  created: boolean;
}

/** Adds the demo connection to `workspaceId` and grants its read-only tools to `agentId`. */
export async function seedDemoMcpConnection(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  options: { vault: Vault; url?: string; agentId?: AgentId },
): Promise<SeededMcpConnection> {
  const [found] = await withTenant(actor.tenant, (tx) =>
    tx
      .select({ id: mcpConnections.id })
      .from(mcpConnections)
      .where(
        and(
          eq(mcpConnections.workspaceId, workspaceId),
          eq(mcpConnections.prefix, DEMO_PMS_MCP.prefix),
        ),
      ),
  );
  if (found) return { connectionId: found.id, created: false };
  const created = await createMcpConnection(
    actor,
    workspaceId,
    {
      name: DEMO_PMS_MCP.name,
      prefix: DEMO_PMS_MCP.prefix,
      url: options.url ?? DEMO_PMS_MCP.defaultUrl,
      auth: { kind: 'bearer', token: DEMO_PMS_MCP.token },
    },
    // The demo server runs on the developer's machine or the Compose network.
    { vault: options.vault, allowPrivate: true },
  );
  const connectionId = created.id as McpConnectionId;
  await withTenant(actor.tenant, async (tx) => {
    for (const tool of DEMO_PMS_TOOLS) {
      await tx.insert(mcpTools).values({
        connectionId,
        name: tool.name,
        orgId: actor.tenant.orgId,
        workspaceId,
        title: tool.title,
        description: tool.description,
        inputSchema: structuredClone(tool.inputSchema) as Record<string, unknown>,
        outputSchema: structuredClone(tool.outputSchema) as Record<string, unknown>,
        annotations: { ...tool.annotations },
      });
    }
    await tx
      .update(mcpConnections)
      .set({
        status: 'connected',
        serverName: DEMO_PMS_MCP.serverName,
        serverVersion: DEMO_PMS_MCP.serverVersion,
        lastTestedAt: new Date().toISOString(),
        lastError: null,
      })
      .where(eq(mcpConnections.id, connectionId));
  });
  await updateMcpTool(actor, workspaceId, connectionId, 'get_availability', { enabled: true });
  await updateMcpTool(actor, workspaceId, connectionId, 'create_hold', {
    enabled: true,
    requireApproval: true,
  });
  if (options.agentId) {
    await grantReadOnlyTools(actor, workspaceId, connectionId, options.agentId);
  }
  return { connectionId, created: true };
}
