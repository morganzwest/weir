// Flow validation against the workspace (SPEC FR-64, FR-34; D-12, D-13, D-18, D-125, D-145).
//
// `validateFlow()` is pure; this module loads what its database-dependent rules need (agents and
// their providers, contracts, knowledge sources, inbound webhooks, the guardrail policy) inside the
// caller's tenant transaction. The publish service always validates with this context, so an
// invalid definition cannot be published by any path; the builder asks for the same issues
// through `validateFlowDraft`. D-245, D-248: the flows its Run flow and For each steps call, and
// the flow's own ID, so a step cannot run its own flow.

import {
  agents,
  contracts,
  contractVersions,
  decisionEngines,
  flows,
  hubspotConnections,
  knowledgeSources,
  mcpTools,
  type OrgId,
  type Tx,
  type WorkspaceId,
  webhooks,
  withTenant,
} from '@weir/db';
import { contractSchemaHash, contractValidator, getPolicy } from '@weir/gateway';
import {
  type ContractField,
  type ContractFieldLike,
  FLOW_STORAGE_COPY,
  type FlowValidation,
  type FlowValidationAgent,
  type FlowValidationCalledFlow,
  type FlowValidationContext,
  type FlowValidationContract,
  type FlowValidationHubspot,
  HUBSPOT_SEND_CHANNELS,
  hubspotInboxScope,
  hubspotSendAccounts,
  isHubspotSendChannel,
  NotFound,
  PROVIDER_LABELS,
  type ProviderId,
  readHubspotChannelAccounts,
  validateFlow,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { connectedProviders } from '../agents/models';
import { assertFlowAccess, assertFlowId, type FlowActor } from './access';
import { loadCallableFlows } from './callable';

interface DraftLike {
  readonly trigger?: {
    readonly kind?: unknown;
    readonly name?: unknown;
    readonly contractId?: unknown;
  };
  readonly nodes?: readonly { readonly type?: unknown; readonly cfg?: Record<string, unknown> }[];
}

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/** IDs and names a draft refers to, read leniently (drafts may be half-configured). */
function referencesOf(input: unknown) {
  const draft = (input ?? {}) as DraftLike;
  const nodes = Array.isArray(draft.nodes) ? draft.nodes : [];
  const agentIds = new Set<string>();
  const sourceIds = new Set<string>();
  const emitted = new Set<string>();
  const calledFlowIds = new Set<string>();
  const tools = new Set<string>();
  let hubspot = false;
  let jev = false;
  for (const node of nodes) {
    const cfg = node?.cfg ?? {};
    // D-309: a Jev decision step needs Jev set up with a key.
    if (node?.type === 'jev') jev = true;
    // D-237: WhatsApp, SMS and email message steps send through a HubSpot connection.
    if (node?.type === 'message' && isHubspotSendChannel(cfg.channel)) hubspot = true;
    if (node?.type === 'agent') {
      const id = asString(cfg.agentId);
      if (id) agentIds.add(id);
    }
    if (node?.type === 'knowledge' && Array.isArray(cfg.sourceIds)) {
      for (const id of cfg.sourceIds) if (asString(id)) sourceIds.add(id as string);
    }
    if (node?.type === 'emit') {
      const event = asString(cfg.event);
      if (event) emitted.add(event);
    }
    if (node?.type === 'subflow' || node?.type === 'foreach') {
      const id = asString(cfg.flowId);
      if (id?.startsWith('flw_')) calledFlowIds.add(id);
    }
    if (node?.type === 'mcp') {
      const contract = asString(cfg.contract);
      if (contract) tools.add(contract);
    }
  }
  return {
    jev,
    agentIds: [...agentIds],
    sourceIds: [...sourceIds],
    emitted: [...emitted],
    calledFlowIds: [...calledFlowIds],
    tools: [...tools],
    hubspot,
    contractId: asString(draft.trigger?.contractId),
    triggerName: asString(draft.trigger?.name),
  };
}

/** Name, type, format and options of each stored field (D-153 template reference checks). */
function fieldsOf(fields: unknown[]): ContractFieldLike[] {
  return fields.flatMap((field) => {
    if (field === null || typeof field !== 'object') return [];
    const { name, type, format, options } = field as Record<string, unknown>;
    if (typeof name !== 'string' || typeof type !== 'string') return [];
    return [
      {
        name,
        type,
        ...(typeof format === 'string' ? { format } : {}),
        ...(Array.isArray(options)
          ? { options: options.filter((o): o is string => typeof o === 'string') }
          : {}),
      },
    ];
  });
}

function requiredFieldsOf(fields: unknown[]): string[] {
  return fields.flatMap((field) => {
    if (field === null || typeof field !== 'object') return [];
    const { name, required } = field as { name?: unknown; required?: unknown };
    return typeof name === 'string' && required === true ? [name] : [];
  });
}

/** A called flow's input field as the value rules read it, nested fields included (D-245). */
function calledFieldOf(field: ContractField): ContractFieldLike {
  return {
    name: field.name,
    type: field.type,
    required: field.required,
    ...(field.format ? { format: field.format } : {}),
    ...(field.options ? { options: [...field.options] } : {}),
    ...(field.fields ? { fields: field.fields.map(calledFieldOf) } : {}),
  };
}

/** Compiles an agent step's output schema the way the agent step does (Ajv strict, D-125). */
function compileJsonSchema(schema: Record<string, unknown>): void {
  contractValidator(contractSchemaHash(schema), schema);
}

/**
 * Loads the validation context for `draft` in the caller's tenant transaction. `flowId` is the flow
 * the draft belongs to (D-248: none of its steps may run it).
 */
export async function loadFlowValidationContext(
  tx: Tx,
  orgId: OrgId,
  workspaceId: WorkspaceId,
  draft: unknown,
  flowId?: string,
): Promise<FlowValidationContext> {
  const refs = referencesOf(draft);
  const policy = await getPolicy(tx, workspaceId);

  const agentMap = new Map<string, FlowValidationAgent>();
  if (refs.agentIds.length > 0) {
    const connected = await connectedProviders(tx, orgId);
    const rows = await tx
      .select({
        id: agents.id,
        name: agents.name,
        status: agents.status,
        kind: agents.kind,
        provider: agents.provider,
      })
      .from(agents)
      .where(
        and(
          eq(agents.workspaceId, workspaceId),
          isNull(agents.deletedAt),
          inArray(agents.id, refs.agentIds as never[]),
        ),
      );
    for (const row of rows) {
      // D-257: a Jev has no provider; validation refuses it before the provider matters.
      const provider = (row.provider ?? '') as ProviderId;
      agentMap.set(row.id, {
        name: row.name,
        kind: row.kind,
        status: row.status,
        providerLabel: PROVIDER_LABELS[provider] ?? row.provider ?? '',
        providerConnected: connected.has(provider),
      });
    }
  }

  const contractsById = new Map<string, FlowValidationContract>();
  const contractsByName = new Map<string, FlowValidationContract>();
  const contractIds = refs.contractId ? [refs.contractId] : [];
  if (contractIds.length > 0 || refs.emitted.length > 0) {
    const rows = await tx
      .select({
        id: contracts.id,
        name: contracts.name,
        risk: contracts.risk,
        status: contracts.status,
        fields: contractVersions.fields,
      })
      .from(contracts)
      .innerJoin(
        contractVersions,
        and(
          eq(contractVersions.contractId, contracts.id),
          eq(contractVersions.version, contracts.currentVersion),
        ),
      )
      .where(
        and(
          eq(contracts.workspaceId, workspaceId),
          or(
            ...(contractIds.length > 0 ? [inArray(contracts.id, contractIds as never[])] : []),
            ...(refs.emitted.length > 0 ? [inArray(contracts.name, refs.emitted)] : []),
          ),
        ),
      );
    for (const row of rows) {
      const contract: FlowValidationContract = {
        name: row.name,
        risk: row.risk,
        status: row.status,
        requiredFields: requiredFieldsOf(row.fields),
        fields: fieldsOf(row.fields),
      };
      if (contractIds.includes(row.id)) contractsById.set(row.id, contract);
      if (refs.emitted.includes(row.name)) contractsByName.set(row.name, contract);
    }
  }

  const knowledgeSourceIds = new Set<string>();
  if (refs.sourceIds.length > 0) {
    const rows = await tx
      .select({ id: knowledgeSources.id })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.workspaceId, workspaceId),
          isNull(knowledgeSources.deletedAt),
          inArray(knowledgeSources.id, refs.sourceIds as never[]),
        ),
      );
    for (const row of rows) knowledgeSourceIds.add(row.id);
  }

  // D-13: plain inbound webhooks only; a web chat endpoint publishes as a channel, not a webhook.
  const webhookEvents = new Set<string>();
  if (refs.triggerName) {
    const rows = await tx
      .select({ eventName: webhooks.eventName })
      .from(webhooks)
      .where(
        and(
          eq(webhooks.workspaceId, workspaceId),
          eq(webhooks.status, 'active'),
          isNull(webhooks.channel),
          eq(webhooks.eventName, refs.triggerName),
        ),
      );
    for (const row of rows) webhookEvents.add(row.eventName);
  }

  // D-245: the flows Run flow and For each steps call, with the inputs they take.
  const calledFlows = new Map<string, FlowValidationCalledFlow>();
  for (const target of await loadCallableFlows(tx, workspaceId, refs.calledFlowIds)) {
    calledFlows.set(target.id, {
      name: target.name,
      status: target.status,
      published: target.published,
      triggerKind: target.triggerKind,
      ...(target.fields ? { fields: target.fields.map(calledFieldOf) } : {}),
    });
  }

  return {
    approvalTier: policy.approvalTier,
    agents: agentMap,
    contractsById,
    contractsByName,
    knowledgeSourceIds,
    webhookEvents,
    ...(refs.hubspot ? { hubspotConnections: await hubspotContext(tx, workspaceId) } : {}),
    ...(refs.jev ? { jevReady: await jevReady(tx, orgId) } : {}),
    ...(refs.tools.length > 0
      ? { readOnlyTools: await readOnlyTools(tx, workspaceId, refs.tools) }
      : {}),
    compileJsonSchema,
    flows: calledFlows,
    ...(flowId ? { flowId } : {}),
  };
}

/**
 * D-314: of these connector contracts, the enabled MCP tools that declare `readOnlyHint` and need
 * no approval (their switch off): lookups that may run before a high-risk trigger's approval.
 */
async function readOnlyTools(
  tx: Tx,
  workspaceId: WorkspaceId,
  names: readonly string[],
): Promise<Set<string>> {
  const rows = await tx
    .select({ name: contracts.name })
    .from(mcpTools)
    .innerJoin(contracts, eq(contracts.id, mcpTools.contractId))
    .where(
      and(
        eq(mcpTools.workspaceId, workspaceId),
        eq(mcpTools.enabled, true),
        eq(mcpTools.requireApproval, false),
        eq(contracts.status, 'active'),
        sql`${mcpTools.annotations}->>'readOnlyHint' = 'true'`,
        inArray(contracts.name, [...names]),
      ),
    );
  return new Set(rows.map((r) => r.name));
}

/** D-309: Jev is set up for the organisation with an API key. */
async function jevReady(tx: Tx, orgId: OrgId): Promise<boolean> {
  const [row] = await tx
    .select({ keyHint: decisionEngines.keyHint })
    .from(decisionEngines)
    .where(and(eq(decisionEngines.orgId, orgId), eq(decisionEngines.engine, 'jev')));
  return Boolean(row?.keyHint);
}

/** D-237: the workspace's HubSpot connections and the send channels each has, oldest first. */
async function hubspotContext(
  tx: Tx,
  workspaceId: WorkspaceId,
): Promise<Map<string, FlowValidationHubspot>> {
  const rows = await tx
    .select({
      id: hubspotConnections.id,
      name: hubspotConnections.name,
      status: hubspotConnections.status,
      inboxIds: hubspotConnections.inboxIds,
      allInboxes: hubspotConnections.allInboxes,
      channelAccounts: hubspotConnections.channelAccounts,
    })
    .from(hubspotConnections)
    .where(eq(hubspotConnections.workspaceId, workspaceId))
    .orderBy(asc(hubspotConnections.createdAt), asc(hubspotConnections.id));
  const out = new Map<string, FlowValidationHubspot>();
  for (const row of rows) {
    const stored = readHubspotChannelAccounts(row.channelAccounts);
    const accounts = new Map<string, string>();
    for (const channel of HUBSPOT_SEND_CHANNELS) {
      for (const account of hubspotSendAccounts(stored, hubspotInboxScope(row), channel)) {
        accounts.set(account.id, channel);
      }
    }
    out.set(row.id, {
      name: row.name,
      status: row.status,
      channels: new Set(accounts.values()),
      accounts,
    });
  }
  return out;
}

/**
 * Validates a draft against the workspace (FR-64) for the builder's live issues, node borders and
 * issues dialog. Any member who can edit flows may ask; nothing is written.
 */
export async function validateFlowDraft(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  draft: unknown,
  flowId?: string,
): Promise<FlowValidation> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  const { tenant } = actor;
  return span('flow.validate', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      // D-248: the draft's own flow, so a step that runs it is refused. An ID that is not a flow
      // of this workspace is not found, like every other ID an action is given.
      if (flowId !== undefined) {
        assertFlowId(flowId);
        const [own] = await tx
          .select({ id: flows.id })
          .from(flows)
          .where(
            and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)),
          );
        if (!own) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      }
      return validateFlow(
        draft,
        await loadFlowValidationContext(tx, tenant.orgId, workspaceId, draft, flowId),
      );
    }),
  );
}
