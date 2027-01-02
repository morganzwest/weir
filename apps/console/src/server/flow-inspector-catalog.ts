// Loads what the flow builder's inspector picks from (T5.3, build-pages §3.5): contracts with their
// live fields, agents with provider status, knowledge sources, connections, flows and the HubSpot
// connections WhatsApp, SMS and email steps send through (D-237). Each list is read with the
// member's own permissions; one they may not read is simply empty (a builder still works, the
// picker just has nothing to offer). Names, IDs and schema field names only.

import { can } from '@weir/auth';
import {
  getRun,
  latestTestResponses,
  latestTestRunId,
  listAgents,
  listCallableFlows,
  listConnections,
  listConnectorTools,
  listContracts,
  listFlows,
  listHubspotSendConnections,
  listKnowledgeSources,
  listModelProviders,
  newFlowTriggerOptions,
} from '@weir/core';
import type { ContractField } from '@weir/schemas';
import { PROVIDER_LABELS } from '@weir/schemas';
import type { CatalogContractField, InspectorCatalog } from '../lib/flow-builder/inspector-catalog';
import { sampleResponseText } from '../lib/flow-builder/sample-response';
import type { TenantContext } from './tenant-context';

const orEmpty = <T>(promise: Promise<T[]>): Promise<T[]> => promise.catch(() => []);

/**
 * Step outputs of the flow's newest test run, by node ID (D-153 sample values). Test runs only:
 * their trigger data was typed by a builder, and the trigger event itself is never included.
 */
async function testRunSamples(
  ctx: TenantContext,
  flowId: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const latest = await latestTestRunId(ctx, flowId);
    if (!latest) return undefined;
    const run = await getRun(ctx, latest);
    const samples: Record<string, unknown> = {};
    for (const step of run.steps) {
      if (step.status === 'completed' && step.output !== null) samples[step.nodeId] = step.output;
    }
    return samples;
  } catch {
    return undefined;
  }
}

/** ADR 0009: the last real responses of the flow's test runs, ready to use as sample responses. */
async function lastResponses(ctx: TenantContext, flowId: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const { nodeId, type, output } of await orEmpty(latestTestResponses(ctx, flowId))) {
    const text = sampleResponseText(type, output);
    if (text !== null) found[nodeId] = text;
  }
  return found;
}

/** A contract field as the inspector reads it (names, types and descriptions only). */
function catalogField(field: ContractField): CatalogContractField {
  return {
    name: field.name,
    type: field.type,
    required: field.required,
    description: field.description,
    ...(field.format ? { format: field.format } : {}),
    ...(field.options ? { options: [...field.options] } : {}),
    ...(field.items ? { items: field.items } : {}),
    ...(field.fields ? { fields: field.fields } : {}),
  };
}

/**
 * Needs only the flow's ID, so the page loads it alongside the flow; the builder supplies the
 * flow's (live) name. Contracts come with their live fields in one query.
 */
export async function loadInspectorCatalog(
  ctx: TenantContext,
  flowId: string,
  base: string,
): Promise<Omit<InspectorCatalog, 'flowName'>> {
  const ws = ctx.workspace.id;
  const [
    agents,
    summaries,
    sources,
    connections,
    flows,
    providers,
    samples,
    responses,
    mcpTools,
    webhooks,
    callable,
    hubspot,
  ] = await Promise.all([
    orEmpty(listAgents(ctx, ws)),
    orEmpty(listContracts(ctx, ws, { withFields: true })),
    orEmpty(listKnowledgeSources(ctx, ws)),
    orEmpty(listConnections(ctx.tenant, ws)),
    listFlows(ctx, ws)
      .then((list) => list.flows)
      .catch(() => []),
    listModelProviders(ctx.tenant)
      .then((view) => view.providers)
      .catch(() => []),
    testRunSamples(ctx, flowId),
    lastResponses(ctx, flowId),
    // T7.10: enabled MCP connector tools, one palette entry each.
    orEmpty(listConnectorTools(ctx.tenant, ws)),
    // Active inbound webhooks, suggested for a webhook trigger's event name.
    can(ctx, 'flows:write') && can(ctx, 'events:read')
      ? newFlowTriggerOptions(ctx, ws, { timeZone: ctx.org.timeZone })
          .then((options) => options.webhooks.map((w) => w.eventName))
          .catch(() => [])
      : Promise.resolve([]),
    // D-245: what Run flow and For each steps can call, with the inputs each takes.
    orEmpty(listCallableFlows(ctx, ws)),
    // D-237: HubSpot connections for WhatsApp, SMS and email steps (names and IDs only).
    orEmpty(listHubspotSendConnections(ctx.tenant, ws)),
  ]);
  const callableById = new Map(callable.map((target) => [target.id as string, target]));
  const connected = new Set(
    providers.filter((p) => p.status === 'connected').map((p) => p.provider as string),
  );
  const agentName = new Map(agents.map((agent) => [agent.id, agent.name]));

  return {
    base,
    flowId,
    contracts: summaries.map((summary) => ({
      id: summary.id,
      name: summary.name,
      title: summary.title,
      version: summary.currentVersion,
      risk: summary.risk,
      status: summary.status,
      agentNames: summary.agentIds.flatMap((id) => {
        const name = agentName.get(id);
        return name ? [name] : [];
      }),
      fields: summary.fields.map((field) => ({
        name: field.name,
        type: field.type,
        required: field.required,
        description: field.description,
        ...(field.format ? { format: field.format } : {}),
        ...(field.options ? { options: [...field.options] } : {}),
        ...(field.items ? { items: field.items } : {}),
        ...(field.fields ? { fields: field.fields } : {}),
      })),
    })),
    agents: agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      model: agent.model,
      providerLabel: PROVIDER_LABELS[agent.provider] ?? agent.provider,
      providerConnected: connected.has(agent.provider),
      status: agent.status,
      knowledgeCount: agent.knowledgeSourceIds.length,
      subscribes: [...agent.subscribes],
    })),
    knowledgeSources: sources.map((source) => ({ id: source.id, name: source.name })),
    connections: connections.map((c) => ({ id: c.id, name: c.name })),
    flows: flows.map((f) => {
      const target = callableById.get(f.id);
      return {
        id: f.id,
        name: f.name,
        status: f.status,
        triggerName: f.trigger.name,
        ...(target
          ? {
              triggerKind: target.triggerKind,
              published: target.published,
              inputs: target.fields ? target.fields.map(catalogField) : null,
            }
          : {}),
      };
    }),
    ...(samples ? { samples } : {}),
    ...(Object.keys(responses).length > 0 ? { lastResponses: responses } : {}),
    ...(webhooks.length > 0 ? { webhookEvents: [...new Set(webhooks)] } : {}),
    ...(hubspot.length > 0 ? { hubspot } : {}),
    ...(mcpTools.length > 0
      ? {
          mcpTools: mcpTools.map((tool) => ({
            connectionName: tool.connectionName,
            contract: tool.contractName,
            title: tool.title,
            description: tool.description,
            ...(tool.summary ? { summary: tool.summary } : {}),
            risk: tool.risk,
            readOnly: tool.readOnly,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            ...(tool.lockedArguments.length > 0 ? { lockedArguments: tool.lockedArguments } : {}),
          })),
        }
      : {}),
  };
}
