// Reads and writes of the `agent.turn` worker (D-123). Every function runs inside the caller's
// withTenant() transaction (golden rule 1); the worker learns the tenant from agentTurnTenant().

import {
  type AgentId,
  type AgentTurnId,
  agentContracts,
  agentKnowledge,
  agentSpendToday,
  agents,
  agentTurns,
  agentVersions,
  agentVoices,
  type ContractId,
  contracts,
  contractVersions,
  conversationMessages,
  decisionEngines,
  type EventId,
  knowledgeSources,
  type MessageId,
  type OrgId,
  organisations,
  orgSettings,
  schema,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  type AgentTurnProgress,
  DEFAULT_POLICY,
  type JevRules,
  KEPT_FROM_AGENT_NOTE,
  PROVIDER_IDS,
  type ProviderId,
  type ReplyStyle,
  readJevRules,
  resolveReplyStyle,
} from '@weir/schemas';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { TurnContract, TurnHistoryMessage } from './prompt';

const { flowVersions, policies, runs } = schema;

export type TurnRow = typeof agentTurns.$inferSelect;

export const isProvider = (value: string): value is ProviderId =>
  (PROVIDER_IDS as readonly string[]).includes(value);

/** Claims the turn for this attempt; null when it already completed (or does not exist). */
export async function claimTurn(tx: Tx, turnId: AgentTurnId, nowIso: string) {
  const [row] = await tx
    .update(agentTurns)
    .set({
      status: 'running',
      attempts: sql`${agentTurns.attempts} + 1`,
      startedAt: sql`coalesce(${agentTurns.startedAt}, ${nowIso}::timestamptz)`,
      // D-272: a reply an earlier attempt left half written is dropped (a decided one was whole).
      streamText: null,
      streamState: sql`case when ${agentTurns.streamState} = 'writing' then (case when ${agentTurns.action} is null then 'discarded' else 'done' end) else ${agentTurns.streamState} end`,
    })
    .where(and(eq(agentTurns.id, turnId), ne(agentTurns.status, 'completed')))
    .returning();
  return row ?? null;
}

interface TurnAgentBase {
  id: AgentId;
  name: string;
  status: 'active' | 'paused';
  deleted: boolean;
  /** D-277: a failed turn also hands the conversation to people. */
  handoffOnFailure: boolean;
  /** D-261: the version of the configuration read (the newest); null before versions began. */
  version: number | null;
}

/** A model-driven agent. */
export interface LlmTurnAgent extends TurnAgentBase {
  kind: 'llm';
  provider: string;
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  dailyBudgetPence: number;
  /** D-222: how it writes to guests: its voice (D-230) with its own settings, or its own style. */
  replyStyle: ReplyStyle;
  /** D-267: connector tool calls one turn may make (1 to 8). */
  maxToolCalls: number;
}

/** D-256: a rules-based agent (no model, prompt or budget). */
export interface JevTurnAgent extends TurnAgentBase {
  kind: 'jev';
  rules: JevRules;
  /** D-307: the Jev engine is set up for the organisation; a Jev skips its turns while it is off. */
  engineOn: boolean;
  /** D-309: the engine has an API key; without one a decision agent skips its turns. */
  engineKeyed: boolean;
}

export type TurnAgent = LlmTurnAgent | JevTurnAgent;

export async function readAgent(tx: Tx, agentId: AgentId): Promise<TurnAgent | null> {
  const [row] = await tx
    .select({
      id: agents.id,
      name: agents.name,
      kind: agents.kind,
      provider: agents.provider,
      model: agents.model,
      systemPrompt: agents.systemPrompt,
      temperature: agents.temperature,
      maxTokens: agents.maxTokens,
      dailyBudgetPence: agents.dailyBudgetPence,
      replyStyle: agents.replyStyle,
      voiceStyle: agentVoices.style,
      jevRules: agents.jevRules,
      maxToolCalls: agents.maxToolCalls,
      handoffOnFailure: agents.handoffOnFailure,
      status: agents.status,
      deletedAt: agents.deletedAt,
      // Read in the same statement as the configuration: a save writes both in one transaction.
      version: sql<
        number | null
      >`(select max(${agentVersions.version}) from ${agentVersions} where ${agentVersions.agentId} = ${agents.id})`,
      // D-307: whether the agent's decision engine is set up (only read for a Jev), in the same
      // statement, so the guard behind the pause costs no extra query.
      engineOn: sql<boolean>`exists (select 1 from ${decisionEngines} where ${decisionEngines.orgId} = ${agents.orgId} and ${decisionEngines.engine} = ${agents.kind})`,
      engineKeyed: sql<boolean>`exists (select 1 from ${decisionEngines} where ${decisionEngines.orgId} = ${agents.orgId} and ${decisionEngines.engine} = ${agents.kind} and ${decisionEngines.encryptedKey} is not null)`,
    })
    .from(agents)
    // D-230: the voice is read when the turn or step starts, so a change to it applies from the
    // agent's next turn.
    .leftJoin(
      agentVoices,
      and(eq(agentVoices.id, agents.voiceId), eq(agentVoices.workspaceId, agents.workspaceId)),
    )
    .where(eq(agents.id, agentId));
  if (!row) return null;
  const base = {
    id: row.id,
    name: row.name,
    status: row.status,
    deleted: row.deletedAt !== null,
    handoffOnFailure: row.handoffOnFailure,
    version: row.version === null ? null : Number(row.version),
  };
  if (row.kind === 'jev') {
    return {
      ...base,
      kind: 'jev',
      rules: readJevRules(row.jevRules),
      engineOn: row.engineOn,
      engineKeyed: row.engineKeyed,
    };
  }
  // `agents_kind_fields_check` keeps every model setting of an `llm` row set (D-257).
  return {
    ...base,
    kind: 'llm',
    provider: row.provider ?? '',
    model: row.model ?? '',
    systemPrompt: row.systemPrompt ?? '',
    temperature: row.temperature ?? 0,
    maxTokens: row.maxTokens ?? 0,
    dailyBudgetPence: row.dailyBudgetPence ?? 0,
    replyStyle: resolveReplyStyle(row.voiceStyle, row.replyStyle),
    maxToolCalls: row.maxToolCalls,
  };
}

export interface TurnPolicy {
  redactPii: boolean;
  piiFields: readonly string[];
  /** D-268: the free-text detector also masks what it finds. */
  piiDetect: boolean;
}

export async function readPolicy(tx: Tx, workspaceId: WorkspaceId): Promise<TurnPolicy> {
  const [row] = await tx
    .select({
      redactPii: policies.redactPii,
      piiFields: policies.piiFields,
      piiDetect: policies.piiDetect,
    })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId));
  // No policy row cannot happen (D-05); fail safe with the default (masking on).
  return (
    row ?? {
      redactPii: DEFAULT_POLICY.redactPii,
      piiFields: DEFAULT_POLICY.piiFields,
      piiDetect: DEFAULT_POLICY.piiDetect,
    }
  );
}

/** The organisation's time zone (default Europe/London). */
export async function readOrgTimeZone(tx: Tx, orgId: OrgId): Promise<string> {
  const [row] = await tx
    .select({ timeZone: organisations.timeZone })
    .from(organisations)
    .where(eq(organisations.id, orgId));
  return row?.timeZone ?? 'Europe/London';
}

export async function readFallbackModel(
  tx: Tx,
  orgId: OrgId,
): Promise<{ provider: ProviderId; model: string } | null> {
  const [row] = await tx
    .select({ provider: orgSettings.fallbackProvider, model: orgSettings.fallbackModel })
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId));
  if (!row?.provider || !row.model || !isProvider(row.provider)) return null;
  return { provider: row.provider, model: row.model };
}

/** Spend today of one agent, in micro-pence (turns and flow steps, D-123). */
export async function spentToday(
  tx: Tx,
  ids: { orgId: OrgId; workspaceId: WorkspaceId; agentId: AgentId },
  now: Date,
): Promise<number> {
  const spend = await agentSpendToday(tx, {
    orgId: ids.orgId,
    workspaceId: ids.workspaceId,
    agentIds: [ids.agentId],
    now,
  });
  return spend.get(ids.agentId)?.spentMicroPence ?? 0;
}

/** Granted, active contracts at their live version: the agent's only tools (golden rule 5). */
export async function readGrantedContracts(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<(TurnContract & { id: ContractId })[]> {
  const rows = await tx
    .select({
      id: contracts.id,
      name: contracts.name,
      version: contracts.currentVersion,
      title: contractVersions.title,
      description: contractVersions.description,
      jsonSchema: contractVersions.jsonSchema,
    })
    .from(agentContracts)
    .innerJoin(
      contracts,
      and(
        eq(contracts.id, agentContracts.contractId),
        eq(contracts.workspaceId, workspaceId),
        eq(contracts.status, 'active'),
      ),
    )
    .innerJoin(
      contractVersions,
      and(
        eq(contractVersions.contractId, contracts.id),
        eq(contractVersions.version, contracts.currentVersion),
      ),
    )
    .where(and(eq(agentContracts.workspaceId, workspaceId), eq(agentContracts.agentId, agentId)))
    .orderBy(asc(contracts.name));
  return rows;
}

export interface TurnSource {
  id: string;
  name: string;
  kind: string;
  config: Record<string, unknown>;
}

/** The agent's knowledge sources that are not removed (FR-40, D-120, D-122). */
export async function readKnowledgeSources(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<TurnSource[]> {
  return tx
    .select({
      id: knowledgeSources.id,
      name: knowledgeSources.name,
      kind: knowledgeSources.kind,
      config: knowledgeSources.config,
    })
    .from(agentKnowledge)
    .innerJoin(
      knowledgeSources,
      and(
        eq(knowledgeSources.id, agentKnowledge.sourceId),
        eq(knowledgeSources.workspaceId, workspaceId),
        isNull(knowledgeSources.deletedAt),
      ),
    )
    .where(and(eq(agentKnowledge.workspaceId, workspaceId), eq(agentKnowledge.agentId, agentId)))
    .orderBy(asc(knowledgeSources.id));
}

/**
 * The conversation before this turn, oldest first (D-123): each earlier event's inbound message
 * once (several agents may have answered it) and every outbound message (turn replies and flow
 * message steps). The newest `limit` messages are kept, so a long conversation keeps its recent
 * context.
 */
export async function readHistory(
  tx: Tx,
  turn: Pick<TurnRow, 'workspaceId' | 'conversationId' | 'createdAt' | 'eventId'>,
  limit: number,
): Promise<TurnHistoryMessage[]> {
  if (!turn.conversationId) return [];
  // One row per earlier event (its first turn), then the newest of those.
  const perEvent = tx
    .selectDistinctOn([agentTurns.eventId], {
      eventId: agentTurns.eventId,
      message: agentTurns.message,
      at: agentTurns.createdAt,
    })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.workspaceId, turn.workspaceId),
        eq(agentTurns.conversationId, turn.conversationId),
        lt(agentTurns.createdAt, turn.createdAt),
        ne(agentTurns.eventId, turn.eventId as EventId),
        isNotNull(agentTurns.message),
      ),
    )
    .orderBy(asc(agentTurns.eventId), asc(agentTurns.createdAt))
    .as('per_event');
  const inbound = await tx
    .select({ message: perEvent.message, at: perEvent.at })
    .from(perEvent)
    .orderBy(desc(perEvent.at), desc(perEvent.eventId))
    .limit(limit);
  const outbound = await tx
    .select({
      body: conversationMessages.body,
      at: conversationMessages.sentAt,
      turnId: conversationMessages.turnId,
      runId: conversationMessages.runId,
      nodeId: conversationMessages.nodeId,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.workspaceId, turn.workspaceId),
        eq(conversationMessages.conversationId, turn.conversationId),
        eq(conversationMessages.direction, 'outbound'),
        eq(conversationMessages.test, false),
        lt(conversationMessages.sentAt, turn.createdAt),
        or(isNotNull(conversationMessages.turnId), isNotNull(conversationMessages.runId)),
      ),
    )
    .orderBy(desc(conversationMessages.sentAt), desc(conversationMessages.id))
    .limit(limit);
  const hidden = await keptFromAgent(
    tx,
    outbound.flatMap((m) => (m.turnId === null && m.runId && m.nodeId ? [m.runId] : [])),
  );
  const merged = [
    ...inbound
      .reverse()
      .map((m) => ({ role: 'user' as const, content: m.message ?? '', at: m.at })),
    // D-209: a message with no turn was sent by a flow's message step, not by the agent.
    ...outbound.reverse().map((m) => ({
      role: 'assistant' as const,
      // D-211: a message step marked "keep from agent" never reaches the model.
      content:
        m.runId && m.nodeId && hidden.has(`${m.runId}:${m.nodeId}`) ? KEPT_FROM_AGENT_NOTE : m.body,
      at: m.at,
      from: m.turnId ? ('agent' as const) : ('flow' as const),
    })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.role === 'user' ? -1 : 1));
  return merged.slice(-limit).map(({ role, content, ...rest }) => ({
    role,
    content,
    ...('from' in rest && rest.from === 'flow' ? { from: 'flow' as const } : {}),
  }));
}

/**
 * The `runId:nodeId` pairs of message steps marked `keepFromAgent` (D-211), read from the
 * published version each run executed. Test runs never reach the history (their messages are
 * `test`), so drafts need no lookup.
 */
async function keptFromAgent(tx: Tx, runIds: string[]): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (runIds.length === 0) return hidden;
  const rows = await tx
    .select({ runId: runs.id, definition: flowVersions.definition })
    .from(runs)
    .innerJoin(
      flowVersions,
      and(eq(flowVersions.flowId, runs.flowId), eq(flowVersions.version, runs.flowVersion)),
    )
    .where(inArray(runs.id, [...new Set(runIds)] as (typeof runs.$inferSelect)['id'][]));
  for (const row of rows) {
    const nodes = (row.definition as { nodes?: unknown }).nodes;
    if (!Array.isArray(nodes)) continue;
    for (const node of nodes as {
      id?: unknown;
      type?: unknown;
      cfg?: { keepFromAgent?: unknown };
    }[]) {
      if (
        node.type === 'message' &&
        node.cfg?.keepFromAgent === true &&
        typeof node.id === 'string'
      ) {
        hidden.add(`${row.runId}:${node.id}`);
      }
    }
  }
  return hidden;
}

/** What the turn decided, saved before the reply is delivered so a retry does not decide again. */
export type TurnDecision = Pick<
  typeof agentTurns.$inferInsert,
  | 'action'
  | 'intent'
  | 'retrieved'
  | 'contractName'
  | 'contractVersion'
  | 'callEventId'
  | 'reason'
  | 'reply'
  | 'provider'
  | 'model'
  | 'systemPromptHash'
  | 'tokensIn'
  | 'tokensOut'
  | 'costMicroPence'
  | 'costUnknown'
  | 'fallback'
  | 'piiMasked'
  | 'jevMatch'
  | 'agentVersion'
  | 'toolCalls'
>;

/**
 * Another attempt claimed the turn while this one worked on it (a job that outlived its time), so
 * this one stops before it does anything twice (ADR 0008).
 */
export class TurnTakenOverError extends Error {
  override readonly name = 'TurnTakenOverError';
  constructor() {
    super('Another attempt has taken this agent turn over.');
  }
}

/**
 * The database refused to save a turn. The driver's own error lists the query's parameters, here
 * guest messages and tool results, and the queue stores the error of a failed job, where redaction
 * and retention do not reach. So this one has the PostgreSQL error code only, and no `cause`.
 */
export class TurnSaveError extends Error {
  override readonly name = 'TurnSaveError';
  constructor(error: unknown) {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = (cause as { code?: unknown } | undefined)?.code;
    super(`The agent turn could not be saved (${typeof code === 'string' ? code : 'no code'}).`);
  }
}

async function savedRows<T>(query: PromiseLike<T[]>): Promise<T[]> {
  try {
    return await query;
  } catch (error) {
    throw new TurnSaveError(error);
  }
}

/**
 * Saves what the turn decided. Throws TurnTakenOverError, which also rolls `tx` back, when another
 * attempt has claimed the turn since (`attempt` is the claim's `attempts`, ADR 0008).
 */
export async function saveDecision(
  tx: Tx,
  turnId: AgentTurnId,
  attempt: number,
  decision: TurnDecision,
): Promise<void> {
  const saved = await savedRows(
    tx
      .update(agentTurns)
      // ADR 0008: a decided turn is never asked again, so its tool results are no longer needed.
      .set({ ...decision, toolProgress: null })
      .where(
        and(
          eq(agentTurns.id, turnId),
          eq(agentTurns.status, 'running'),
          eq(agentTurns.attempts, attempt),
        ),
      )
      .returning({ id: agentTurns.id }),
  );
  if (saved.length === 0) throw new TurnTakenOverError();
}

/**
 * Saves the tool calls so far of an undecided turn (ADR 0008). False when another attempt has
 * claimed the turn since (`attempt` is the claim's `attempts`) or it has decided: the caller must
 * then stop, and must not call a tool.
 */
export async function saveProgress(
  tx: Tx,
  turnId: AgentTurnId,
  attempt: number,
  progress: AgentTurnProgress,
): Promise<boolean> {
  const saved = await savedRows(
    tx
      .update(agentTurns)
      .set({ toolProgress: progress })
      .where(
        and(
          eq(agentTurns.id, turnId),
          eq(agentTurns.status, 'running'),
          eq(agentTurns.attempts, attempt),
          isNull(agentTurns.action),
        ),
      )
      .returning({ id: agentTurns.id }),
  );
  return saved.length > 0;
}

/** Settles the turn; false when another attempt settled it first. */
export async function completeTurn(
  tx: Tx,
  turnId: AgentTurnId,
  patch: { replyMessageId: MessageId | null },
  nowIso: string,
): Promise<boolean> {
  const done = await tx
    .update(agentTurns)
    .set({
      status: 'completed',
      replyMessageId: patch.replyMessageId,
      endedAt: nowIso,
      // D-272: the conversation message replaces the reply written live.
      streamText: null,
      streamState: sql`case when ${agentTurns.streamState} = 'writing' then 'done' else ${agentTurns.streamState} end`,
    })
    .where(
      and(
        eq(agentTurns.id, turnId),
        eq(agentTurns.status, 'running'),
        isNotNull(agentTurns.action),
      ),
    )
    .returning({ id: agentTurns.id });
  return done.length > 0;
}

export async function readTurn(tx: Tx, turnId: AgentTurnId): Promise<TurnRow | null> {
  const [row] = await tx.select().from(agentTurns).where(eq(agentTurns.id, turnId));
  return row ?? null;
}
