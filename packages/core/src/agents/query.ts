// Reading agents (SPEC FR-40, FR-47, prototype agents-pages §1, §2, D-12, D-120): the agent with
// its grants and subscriptions, the Agents list rows with today's usage, everything the Agent page
// shows, and the flows that use an agent. Every member reads agents; every read runs in
// withTenant() (golden rule 1). Deleted agents are never returned (D-12). These read model-driven
// agents (`kind = 'llm'`); a Jev is read by ./jev.ts (D-257), and the Activity tab serves both.

import {
  type AgentId,
  agentContracts,
  agentKnowledge,
  agentSpendToday,
  agentSubscriptions,
  agents,
  agentTurns,
  contracts,
  contractVersions,
  flows,
  flowVersions,
  type OrgId,
  runs,
  schema,
  steps,
  type Tx,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  AGENT_COPY,
  AGENT_LIMITS,
  type AgentDetail,
  type AgentModelGroup,
  type AgentStatus,
  type AgentTurnAction,
  type AgentTurnToolCall,
  type ContractField,
  type ContractRisk,
  type ContractStatus,
  type JevMatch,
  NotFound,
  type ProviderId,
  readJevMatch,
  readTurnToolCalls,
  readVoiceOverrides,
  resolveReplyStyle,
  type StepStatus,
  type VoiceOption,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import { type AgentDraftView, agentDraftView } from './draft-store';
import {
  type AgentKnowledgeCatalog,
  type AgentKnowledgeSource,
  workspaceKnowledgeSources,
} from './knowledge';
import { agentModelGroups } from './models';
import { type StoredVoice, voiceOptions, voicesById } from './voice-store';

const agentColumns = {
  id: agents.id,
  workspaceId: agents.workspaceId,
  name: agents.name,
  purpose: agents.purpose,
  provider: agents.provider,
  model: agents.model,
  systemPrompt: agents.systemPrompt,
  temperature: agents.temperature,
  maxTokens: agents.maxTokens,
  dailyBudgetPence: agents.dailyBudgetPence,
  replyStyle: agents.replyStyle,
  voiceId: agents.voiceId,
  maxToolCalls: agents.maxToolCalls,
  handoffOnFailure: agents.handoffOnFailure,
  status: agents.status,
  createdAt: agents.createdAt,
  updatedAt: agents.updatedAt,
};

/** A column's value as selected: nullable unless the column is NOT NULL (D-257). */
type Selected<C> = C extends { _: { notNull: true; data: infer D } }
  ? D
  : C extends { _: { data: infer D } }
    ? D | null
    : never;

type AgentRow = Omit<
  { [K in keyof typeof agentColumns]: Selected<(typeof agentColumns)[K]> },
  'voiceId'
> & { voiceId: VoiceId | null };

/** Grants, knowledge and subscriptions of these agents, keyed by agent ID. */
export async function agentLinks(tx: Tx, ids: AgentId[]) {
  const contractsBy = new Map<string, { id: string; name: string }[]>();
  const knowledgeBy = new Map<string, string[]>();
  const subscribesBy = new Map<string, string[]>();
  if (ids.length === 0) return { contractsBy, knowledgeBy, subscribesBy };
  // One after another: a transaction is one connection, and pg refuses overlapping queries.
  const granted = await tx
    .select({ agentId: agentContracts.agentId, id: contracts.id, name: contracts.name })
    .from(agentContracts)
    .innerJoin(contracts, eq(contracts.id, agentContracts.contractId))
    .where(inArray(agentContracts.agentId, ids))
    .orderBy(asc(contracts.name));
  const knowledge = await tx
    .select({ agentId: agentKnowledge.agentId, id: agentKnowledge.sourceId })
    .from(agentKnowledge)
    .where(inArray(agentKnowledge.agentId, ids))
    .orderBy(asc(agentKnowledge.createdAt), asc(agentKnowledge.sourceId));
  const subscribed = await tx
    .select({ agentId: agentSubscriptions.agentId, name: agentSubscriptions.eventName })
    .from(agentSubscriptions)
    .where(inArray(agentSubscriptions.agentId, ids))
    .orderBy(asc(agentSubscriptions.createdAt), asc(agentSubscriptions.eventName));
  for (const row of granted) {
    const list = contractsBy.get(row.agentId) ?? [];
    list.push({ id: row.id, name: row.name });
    contractsBy.set(row.agentId, list);
  }
  for (const row of knowledge) {
    const list = knowledgeBy.get(row.agentId) ?? [];
    list.push(row.id);
    knowledgeBy.set(row.agentId, list);
  }
  for (const row of subscribed) {
    const list = subscribesBy.get(row.agentId) ?? [];
    list.push(row.name);
    subscribesBy.set(row.agentId, list);
  }
  return { contractsBy, knowledgeBy, subscribesBy };
}

/** The links of these agents and their voices (D-230), keyed by agent ID and voice ID. */
async function detailLinks(tx: Tx, workspaceId: WorkspaceId, rows: AgentRow[]) {
  const links = await agentLinks(
    tx,
    rows.map((row) => row.id),
  );
  const voices: Map<string, StoredVoice> = await voicesById(
    tx,
    workspaceId,
    rows.flatMap((row) => (row.voiceId ? [row.voiceId] : [])),
  );
  return { ...links, voices };
}

function toDetail(row: AgentRow, links: Awaited<ReturnType<typeof detailLinks>>): AgentDetail {
  const { voiceId, ...rest } = row;
  const voice = voiceId ? links.voices.get(voiceId) : undefined;
  // `agents_kind_fields_check` keeps every model setting of an `llm` row set (D-257).
  return {
    ...rest,
    provider: row.provider as ProviderId,
    model: row.model ?? '',
    systemPrompt: row.systemPrompt ?? '',
    temperature: row.temperature ?? 0,
    maxTokens: row.maxTokens ?? 0,
    dailyBudgetPence: row.dailyBudgetPence ?? 0,
    // D-230: the voice with the agent's own settings applied, or the agent's own style.
    replyStyle: resolveReplyStyle(voice ? voice.style : null, row.replyStyle),
    voice: voice ? { id: voice.id, name: voice.name } : null,
    voiceOverrides: voice ? readVoiceOverrides(row.replyStyle) : {},
    status: row.status as AgentStatus,
    contracts: links.contractsBy.get(row.id) ?? [],
    knowledgeSourceIds: links.knowledgeBy.get(row.id) ?? [],
    subscribes: links.subscribesBy.get(row.id) ?? [],
  };
}

/** The agent (not deleted) with its links, or null. Runs in the caller's transaction. */
export async function loadAgentDetail(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentDetail | null> {
  const [row] = await tx
    .select(agentColumns)
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        isNull(agents.deletedAt),
        eq(agents.kind, 'llm'),
      ),
    );
  if (!row) return null;
  return toDetail(row, await detailLinks(tx, workspaceId, [row]));
}

/** Whether the agent (either kind, not deleted) is in the workspace. */
async function agentExists(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId): Promise<boolean> {
  const [row] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  return row !== undefined;
}

/** One agent. NotFound for another workspace, a deleted agent or a malformed ID. */
export async function getAgent(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentDetail> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  return span('agent.get', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const detail = await loadAgentDetail(tx, workspaceId, agentId);
      if (!detail) throw new NotFound(AGENT_COPY.notFound);
      return detail;
    }),
  );
}

/** Every agent of the workspace that is not deleted, by name. */
export async function listAgents(
  reader: AgentActor,
  workspaceId: WorkspaceId,
): Promise<AgentDetail[]> {
  assertAgentAccess(reader, workspaceId);
  return span('agent.list', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, (tx) => loadAgents(tx, workspaceId)),
  );
}

async function loadAgents(tx: Tx, workspaceId: WorkspaceId): Promise<AgentDetail[]> {
  const rows = await tx
    .select(agentColumns)
    .from(agents)
    .where(
      and(eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt), eq(agents.kind, 'llm')),
    )
    .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id))
    .limit(AGENT_LIMITS.listMax);
  const links = await detailLinks(tx, workspaceId, rows);
  return rows.map((row) => toDetail(row, links));
}

/** Today's usage of an agent (agents-pages §1, §2.4): calendar day in the org time zone (mon#7). */
export interface AgentUsage {
  /** Integer micro-pence (D-118). */
  spendTodayMicroPence: number;
  turnsToday: number;
  stepsToday: number;
}

export interface AgentReadDeps {
  /** Defaults to the system clock; "today" is measured from it. */
  now?: () => Date;
  knowledge?: AgentKnowledgeCatalog;
}

/**
 * Usage today per agent: conversation turns and agent steps since midnight in the organisation's
 * time zone, with their cost. The same definition as the gateway's Budget check (D-123).
 */
export async function usageToday(
  tx: Tx,
  ids: { orgId: OrgId; workspaceId: WorkspaceId },
  agentIds: AgentId[],
  now: Date,
): Promise<Map<string, AgentUsage>> {
  const usage = new Map<string, AgentUsage>();
  if (agentIds.length === 0) return usage;
  const spend = await agentSpendToday(tx, { ...ids, agentIds, now });
  for (const [id, today] of spend) {
    usage.set(id, {
      spendTodayMicroPence: today.spentMicroPence,
      turnsToday: today.turns,
      stepsToday: today.steps,
    });
  }
  return usage;
}

/** One card of the Agents list (agents-pages §1). */
export interface AgentListRow extends AgentDetail {
  usage: AgentUsage;
}

/** The Agents list: every agent with its links and today's usage. */
export async function listAgentRows(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  deps: AgentReadDeps = {},
): Promise<AgentListRow[]> {
  assertAgentAccess(reader, workspaceId);
  const now = deps.now?.() ?? new Date();
  return span('agent.list_rows', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const list = await loadAgents(tx, workspaceId);
      const usage = await usageToday(
        tx,
        { orgId: reader.tenant.orgId, workspaceId },
        list.map((a) => a.id as AgentId),
        now,
      );
      return list.map((agent) => ({
        ...agent,
        usage: usage.get(agent.id) ?? { spendTodayMicroPence: 0, turnsToday: 0, stepsToday: 0 },
      }));
    }),
  );
}

/** A flow whose draft or live version has an agent step with this agent (D-120). */
export interface AgentFlowRef {
  id: string;
  name: string;
}

/** Flows (not deleted) that use the agent in their draft or live version, by name. */
export async function flowsUsingAgent(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentFlowRef[]> {
  const path = '$.nodes[*] ? (@.type == "agent" && @.cfg.agentId == $id)';
  const vars = sql`jsonb_build_object('id', ${agentId}::text)`;
  return tx
    .select({ id: flows.id, name: flows.name })
    .from(flows)
    .leftJoin(
      flowVersions,
      and(eq(flowVersions.flowId, flows.id), eq(flowVersions.version, flows.currentVersion)),
    )
    .where(
      and(
        eq(flows.workspaceId, workspaceId),
        isNull(flows.deletedAt),
        sql`(jsonb_path_exists(${flows.draft}, ${path}::jsonpath, ${vars})
             or coalesce(jsonb_path_exists(${flowVersions.definition}, ${path}::jsonpath, ${vars}), false))`,
      ),
    )
    .orderBy(asc(flows.name), asc(flows.id));
}

/** A workspace contract on the Access tab (agents-pages §2.5). */
export interface AgentContractOption {
  id: string;
  name: string;
  version: number;
  title: string;
  approvalPolicy: string;
  risk: ContractRisk;
  status: ContractStatus;
}

/** The workspace's contracts for the grant lists, by name (agents-pages §1, §2.5). */
async function contractOptions(tx: Tx, workspaceId: WorkspaceId): Promise<AgentContractOption[]> {
  return tx
    .select({
      id: contracts.id,
      name: contracts.name,
      version: contracts.currentVersion,
      title: contractVersions.title,
      approvalPolicy: contracts.approvalPolicy,
      risk: contracts.risk,
      status: contracts.status,
    })
    .from(contracts)
    .innerJoin(
      contractVersions,
      and(
        eq(contractVersions.contractId, contracts.id),
        eq(contractVersions.version, contracts.currentVersion),
      ),
    )
    .where(eq(contracts.workspaceId, workspaceId))
    .orderBy(asc(contracts.name));
}

/** A contract with the fields of its live version, for a Jev's contract calls (D-256). */
export interface JevContractOption extends AgentContractOption {
  fields: ContractField[];
}

/** The workspace's contracts with their live fields, by name. */
export async function contractOptionsWithFields(
  tx: Tx,
  workspaceId: WorkspaceId,
): Promise<JevContractOption[]> {
  const rows = await tx
    .select({
      id: contracts.id,
      name: contracts.name,
      version: contracts.currentVersion,
      title: contractVersions.title,
      approvalPolicy: contracts.approvalPolicy,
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
    .where(eq(contracts.workspaceId, workspaceId))
    .orderBy(asc(contracts.name));
  return rows.map((row) => ({
    ...row,
    fields: Array.isArray(row.fields) ? (row.fields as ContractField[]) : [],
  }));
}

/** What the New agent dialog offers (agents-pages §1): the model select and the contracts. */
export interface AgentFormOptions {
  models: AgentModelGroup[];
  contracts: AgentContractOption[];
}

/** The New agent dialog's options. Every member may read them; creating needs `agents:write`. */
export async function getAgentFormOptions(
  reader: AgentActor,
  workspaceId: WorkspaceId,
): Promise<AgentFormOptions> {
  assertAgentAccess(reader, workspaceId);
  const { tenant } = reader;
  return span('agent.form_options', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => ({
      models: await agentModelGroups(tx, tenant.orgId),
      contracts: await contractOptions(tx, workspaceId),
    })),
  );
}

/** Everything the Agent page shows besides activity (agents-pages §2). */
export interface AgentPage {
  agent: AgentDetail;
  usage: AgentUsage;
  models: AgentModelGroup[];
  contracts: AgentContractOption[];
  knowledge: AgentKnowledgeSource[];
  flows: AgentFlowRef[];
  /** D-230: the workspace's voices for the "Voice" select. */
  voices: VoiceOption[];
  /** D-322: the agent's draft (never seen by guests), or null. */
  draft: AgentDraftView | null;
}

/** The Agent page. NotFound for another workspace, a deleted agent or a malformed ID. */
export async function getAgentPage(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  deps: AgentReadDeps = {},
): Promise<AgentPage> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  const now = deps.now?.() ?? new Date();
  const knowledge = deps.knowledge ?? workspaceKnowledgeSources;
  const { tenant } = reader;
  return span('agent.page', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await loadAgentDetail(tx, workspaceId, agentId);
      if (!agent) throw new NotFound(AGENT_COPY.notFound);
      const usage = await usageToday(
        tx,
        { orgId: reader.tenant.orgId, workspaceId },
        [agentId],
        now,
      );
      const contractRows = await contractOptions(tx, workspaceId);
      return {
        agent,
        usage: usage.get(agentId) ?? { spendTodayMicroPence: 0, turnsToday: 0, stepsToday: 0 },
        models: await agentModelGroups(tx, tenant.orgId),
        contracts: contractRows,
        knowledge: await knowledge.list(tx, workspaceId),
        flows: await flowsUsingAgent(tx, workspaceId, agentId),
        voices: await voiceOptions(tx, workspaceId),
        draft: await agentDraftView(tx, workspaceId, agentId),
      };
    }),
  );
}

const { events } = schema;
const DAY_MS = 86_400_000;

/** A conversation turn on the Activity tab (FR-47, `agent_turns`, D-123). */
export interface AgentTurnActivity {
  id: string;
  ts: string;
  eventId: string;
  /** The guest's words, or the event name when the event carried no message. */
  message: string;
  /** What the turn did; `working` until it settles. */
  outcome: AgentTurnAction | 'working';
  contractName: string | null;
  /** D-267: every tool call of the turn, in order (references only). */
  toolCalls: AgentTurnToolCall[];
  costMicroPence: number;
  /** D-309: input tokens the turn spent (a model's, or Jev's when it was asked). */
  tokensIn: number;
  /** D-256: the rule of a Jev that decided the turn; null for a model-driven agent. */
  rule: JevMatch | null;
  /** D-261: the agent version the turn ran with; null before versions began. */
  version: number | null;
  /** D-317: the conversation the turn replied in (opens the conversation drawer); null if none. */
  conversationId: string | null;
}

/** An agent step inside a durable run on the Activity tab (FR-47). */
export interface AgentStepActivity {
  id: string;
  runId: string;
  ts: string;
  flowName: string;
  stepName: string;
  status: StepStatus;
  /** FR-44 decision, when the step produced one. */
  decision: string | null;
  costMicroPence: number;
  /** D-261: the agent version the step ran with; null before versions began. */
  version: number | null;
}

export interface AgentActivity {
  turns: AgentTurnActivity[];
  turns24h: number;
  steps: AgentStepActivity[];
}

/** The Activity tab: the newest conversation turns and agent steps. Needs `runs:read`. */
export async function getAgentActivity(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  deps: Pick<AgentReadDeps, 'now'> = {},
): Promise<AgentActivity> {
  assertAgentAccess(reader, workspaceId, 'runs:read');
  assertAgentId(agentId);
  return span('agent.activity', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      // Either kind (D-257): a Jev's turns are listed here too.
      if (!(await agentExists(tx, workspaceId, agentId))) throw new NotFound(AGENT_COPY.notFound);
      const rows = await tx
        .select({
          id: steps.id,
          runId: steps.runId,
          ts: steps.createdAt,
          flowName: flows.name,
          stepName: steps.name,
          status: steps.status,
          decision: sql<string | null>`${steps.output}->>'decision'`,
          cost: sql<string>`coalesce((${steps.agent}->>'costMicroPence')::bigint, 0)::text`,
          version: sql<string | null>`${steps.agent}->>'agentVersion'`,
        })
        .from(steps)
        .innerJoin(runs, eq(runs.id, steps.runId))
        .innerJoin(flows, eq(flows.id, runs.flowId))
        .where(
          and(
            eq(steps.workspaceId, workspaceId),
            eq(steps.type, 'agent'),
            sql`${steps.agent}->>'agentId' = ${agentId}`,
          ),
        )
        .orderBy(desc(steps.createdAt), desc(steps.id))
        .limit(AGENT_LIMITS.activitySteps);
      const turnRows = await tx
        .select({
          id: agentTurns.id,
          ts: agentTurns.createdAt,
          eventId: agentTurns.eventId,
          eventName: events.name,
          message: agentTurns.message,
          status: agentTurns.status,
          action: agentTurns.action,
          contractName: agentTurns.contractName,
          toolCalls: agentTurns.toolCalls,
          costMicroPence: agentTurns.costMicroPence,
          tokensIn: agentTurns.tokensIn,
          jevMatch: agentTurns.jevMatch,
          version: agentTurns.agentVersion,
          conversationId: agentTurns.conversationId,
        })
        .from(agentTurns)
        .innerJoin(events, eq(events.id, agentTurns.eventId))
        .where(
          and(eq(agentTurns.workspaceId, workspaceId), eq(agentTurns.agentId, agentId as AgentId)),
        )
        .orderBy(desc(agentTurns.createdAt), desc(agentTurns.id))
        .limit(AGENT_LIMITS.activityTurns);
      const since = new Date((deps.now?.() ?? new Date()).getTime() - DAY_MS).toISOString();
      const [recent] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.workspaceId, workspaceId),
            eq(agentTurns.agentId, agentId as AgentId),
            sql`${agentTurns.createdAt} >= ${since}::timestamptz`,
            sql`${agentTurns.action} is distinct from 'skipped'`,
          ),
        );
      return {
        turns: turnRows.map((row) => ({
          id: row.id,
          ts: row.ts,
          eventId: row.eventId,
          message: row.message ?? row.eventName,
          outcome: row.status === 'completed' && row.action ? row.action : ('working' as const),
          contractName: row.contractName,
          toolCalls: readTurnToolCalls(row.toolCalls),
          costMicroPence: row.costMicroPence,
          tokensIn: row.tokensIn,
          rule: readJevMatch(row.jevMatch),
          version: row.version,
          conversationId: row.conversationId,
        })),
        turns24h: recent?.count ?? 0,
        steps: rows.map(({ cost, version, ...row }) => ({
          ...row,
          status: row.status as StepStatus,
          costMicroPence: Number(cost),
          version: version !== null && /^\d+$/.test(version) ? Number(version) : null,
        })),
      };
    }),
  );
}
