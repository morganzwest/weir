// Agents service (SPEC FR-40, FR-42, FR-32 from the agent side, D-12, D-25, D-95, D-120, D-230):
// create, change the configuration and voice (the ledger records before and after), replace the
// access set
// (contracts, knowledge, subscriptions), pause, activate and delete. Every change writes its
// ledger entry in the same transaction (golden rule 3), every database access goes through
// withTenant() (golden rule 1), and summaries name no person (D-95).

import {
  type AgentId,
  agentContracts,
  agentKnowledge,
  agentSubscriptions,
  agents,
  type ContractId,
  contracts,
  isId,
  type KnowledgeSourceId,
  newId,
  type TenantCtx,
  type Tx,
  type UserId,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append, sha256Hex } from '@weir/ledger';
import {
  AGENT_COPY,
  AGENT_DEFAULTS,
  type AgentDetail,
  type AgentKind,
  applyVoice,
  Conflict,
  type ContractRisk,
  type CreateAgentInput,
  createAgentSchema,
  type DeleteAgentInput,
  decisionEngineOfKind,
  defaultSystemPrompt,
  deleteAgentSchema,
  JEV_COPY,
  NotFound,
  PROVIDER_LABELS,
  type ProviderId,
  type ReplyStyle,
  readReplyStyle,
  readVoiceOverrides,
  type SetAgentAccessInput,
  setAgentAccessSchema,
  type UpdateAgentInput,
  updateAgentSchema,
  ValidationFailed,
  VOICE_COPY,
  type VoiceOverrides,
  voiceOverridesFrom,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { assertDecisionEngineOn } from '../providers/decision-engines';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import { type AgentKnowledgeCatalog, workspaceKnowledgeSources } from './knowledge';
import { assertModelChoice, connectedProviders } from './models';
import { flowsUsingAgent, loadAgentDetail } from './query';
import { recordAgentVersion } from './versions';
import { type StoredVoice, voicesById } from './voice-store';

const UNIQUE_VIOLATION = '23505';

function pgCode(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

/** Maps the name index to the copy; everything else is rethrown. */
export async function nameConflicts<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    const { code, constraint } = pgCode(error);
    if (code === UNIQUE_VIOLATION && constraint === 'agents_workspace_name_unique') {
      throw new Conflict(AGENT_COPY.nameTaken, { cause: error });
    }
    throw error;
  }
}

export const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

/** `sha256_hex(system_prompt)`, recorded instead of the prompt in summaries (D-120). */
export const promptHash = (prompt: string) => sha256Hex(prompt);

export interface AgentDeps {
  /**
   * Refuse a provider that is not connected (default). Only the reference tenant seed turns it
   * off, because the demo tenant has no provider keys (D-120).
   */
  requireConnectedProvider?: boolean;
  /** Knowledge sources that may be granted (T3.6). */
  knowledge?: AgentKnowledgeCatalog;
  /** Defaults to the system clock (soft-delete time). */
  now?: () => Date;
}

export function invalid(path: string, message: string): ValidationFailed {
  return new ValidationFailed(message, [{ path, message }]);
}

export interface LockedAgent {
  id: AgentId;
  name: string;
  purpose: string;
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  dailyBudgetPence: number;
  /** The style it replies with: its voice with its own settings, or its own style (D-230). */
  replyStyle: ReplyStyle;
  /** D-230: its voice, or null for its own (custom) style. */
  voiceId: VoiceId | null;
  /** D-230: the settings it sets for itself over its voice (empty without one). */
  voiceOverrides: VoiceOverrides;
  /** D-267. */
  maxToolCalls: number;
  /** D-277: "Hand off when something goes wrong". */
  handoffOnFailure: boolean;
  status: 'active' | 'paused';
  updatedAt: string;
}

/** The model-driven agent (not deleted), locked for the rest of the transaction. */
export async function lockAgent(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<LockedAgent> {
  const [row] = await tx
    .select({
      id: agents.id,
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
      updatedAt: agents.updatedAt,
    })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        isNull(agents.deletedAt),
        eq(agents.kind, 'llm'),
      ),
    )
    .for('update');
  if (!row) throw new NotFound(AGENT_COPY.notFound);
  const voice = row.voiceId
    ? (await voicesById(tx, workspaceId, [row.voiceId])).get(row.voiceId)
    : undefined;
  const voiceOverrides = voice ? readVoiceOverrides(row.replyStyle) : {};
  // `agents_kind_fields_check` keeps every model setting of an `llm` row set (D-257).
  return {
    ...row,
    provider: row.provider as ProviderId,
    model: row.model ?? '',
    systemPrompt: row.systemPrompt ?? '',
    temperature: row.temperature ?? 0,
    maxTokens: row.maxTokens ?? 0,
    dailyBudgetPence: row.dailyBudgetPence ?? 0,
    replyStyle: voice ? applyVoice(voice.style, voiceOverrides) : readReplyStyle(row.replyStyle),
    voiceId: voice ? voice.id : null,
    voiceOverrides,
  };
}

/** What `agents.reply_style` holds (D-230): the overrides with a voice, else the whole style. */
const storedStyle = (agent: Pick<LockedAgent, 'replyStyle' | 'voiceId' | 'voiceOverrides'>) =>
  agent.voiceId ? { ...agent.voiceOverrides } : { ...agent.replyStyle };

/** An agent of either kind (not deleted), locked for the rest of the transaction (D-257). */
export interface LockedAnyAgent {
  id: AgentId;
  name: string;
  kind: AgentKind;
  provider: ProviderId | null;
  model: string | null;
  status: 'active' | 'paused';
  updatedAt: string;
}

export async function lockAnyAgent(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  kind?: AgentKind,
): Promise<LockedAnyAgent> {
  const [row] = await tx
    .select({
      id: agents.id,
      name: agents.name,
      kind: agents.kind,
      provider: agents.provider,
      model: agents.model,
      status: agents.status,
      updatedAt: agents.updatedAt,
    })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        isNull(agents.deletedAt),
        ...(kind ? [eq(agents.kind, kind)] : []),
      ),
    )
    .for('update');
  if (!row) throw new NotFound(kind === 'jev' ? JEV_COPY.notFound : AGENT_COPY.notFound);
  return { ...row, provider: row.provider as ProviderId | null };
}

export function assertUnchangedSince(
  agent: { updatedAt: string },
  expectedUpdatedAt: string,
): void {
  if (Date.parse(expectedUpdatedAt) !== Date.parse(agent.updatedAt)) {
    throw new Conflict(AGENT_COPY.changed);
  }
}

async function detailOrThrow(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const detail = await loadAgentDetail(tx, workspaceId, agentId);
  if (!detail) throw new NotFound(AGENT_COPY.notFound);
  return detail;
}

export interface ContractChoice {
  id: ContractId;
  name: string;
  risk: ContractRisk;
  status: 'active' | 'deprecated';
}

/** The workspace contracts with these IDs; ValidationFailed when one is not there. */
export async function contractsById(
  tx: Tx,
  workspaceId: WorkspaceId,
  ids: string[],
): Promise<Map<string, ContractChoice>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({
      id: contracts.id,
      name: contracts.name,
      risk: contracts.risk,
      status: contracts.status,
    })
    .from(contracts)
    .where(and(eq(contracts.workspaceId, workspaceId), inArray(contracts.id, ids as ContractId[])));
  if (rows.length !== ids.length) throw invalid('contractIds', AGENT_COPY.contractUnknown);
  return new Map(rows.map((row) => [row.id, row]));
}

/** New grants: never a deprecated contract; high risk needs `confirmHighRisk` (agents#12). */
export function checkNewGrants(
  granted: ContractChoice[],
  confirmHighRisk: boolean | undefined,
): boolean {
  const deprecated = granted.find((c) => c.status === 'deprecated');
  if (deprecated) throw invalid('contractIds', AGENT_COPY.contractDeprecated(deprecated.name));
  const highRisk = granted.some((c) => c.risk === 'high');
  if (highRisk && confirmHighRisk !== true) {
    throw invalid('confirmHighRisk', AGENT_COPY.confirmHighRisk);
  }
  return highRisk;
}

export const ref = (c: { id: string; name: string }) => ({ id: c.id, name: c.name });

/**
 * Creates an agent (agents-pages §1): active, with the New agent defaults, its contract grants and
 * subscriptions, and writes `agent.created`. Needs `agents:write`; the model must be a priced
 * chat model of a connected provider.
 */
export async function createAgent(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  input: CreateAgentInput,
  deps: AgentDeps = {},
): Promise<AgentDetail> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const parsed = parseInput(
    createAgentSchema,
    input,
    'The agent could not be created. Fix the fields listed in errors and try again.',
  );
  const purpose = parsed.purpose || AGENT_DEFAULTS.purpose;
  const values = {
    name: parsed.name,
    purpose,
    provider: parsed.provider,
    model: parsed.model,
    systemPrompt: parsed.systemPrompt ?? defaultSystemPrompt(parsed.name, purpose),
    temperature: parsed.temperature ?? AGENT_DEFAULTS.temperature,
    maxTokens: parsed.maxTokens ?? AGENT_DEFAULTS.maxTokens,
    dailyBudgetPence: parsed.dailyBudgetPence ?? AGENT_DEFAULTS.dailyBudgetPence,
  };
  const contractIds = parsed.contractIds ?? [];
  const subscribes = parsed.subscribes ?? [];
  const { tenant } = actor;
  return span('agent.create', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        await assertModelChoice(
          tx,
          tenant.orgId,
          values.provider,
          values.model,
          deps.requireConnectedProvider ?? true,
        );
        const chosen = await contractsById(tx, workspaceId, contractIds);
        const granted = contractIds.map((id) => chosen.get(id) as ContractChoice);
        const highRisk = checkNewGrants(granted, parsed.confirmHighRisk);
        const id = newId('ag');
        await tx.insert(agents).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          ...values,
          createdBy: userOf(tenant),
        });
        if (granted.length > 0) {
          await tx.insert(agentContracts).values(
            granted.map((c) => ({
              agentId: id,
              contractId: c.id,
              orgId: tenant.orgId,
              workspaceId,
              grantedBy: userOf(tenant),
            })),
          );
        }
        if (subscribes.length > 0) {
          await tx.insert(agentSubscriptions).values(
            subscribes.map((eventName) => ({
              agentId: id,
              eventName,
              orgId: tenant.orgId,
              workspaceId,
              createdBy: userOf(tenant),
            })),
          );
        }
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.created',
          actor: tenant.actor,
          subject: { kind: 'agent', id },
          summary: `${values.name} created on ${values.model}`,
          payload: {
            provider: values.provider,
            model: values.model,
            temperature: values.temperature,
            maxTokens: values.maxTokens,
            dailyBudgetPence: values.dailyBudgetPence,
            promptHash: promptHash(values.systemPrompt),
            contracts: granted.map(ref),
            knowledge: [],
            subscribes,
            ...(highRisk ? { confirmedHighRisk: true } : {}),
          },
        });
        await recordAgentVersion(tx, tenant, { workspaceId, agentId: id, change: 'created' });
        return detailOrThrow(tx, workspaceId, id);
      }),
    ),
  );
}

/**
 * What `agent.updated` records before and after (D-120): with a voice (D-230), its ID and the
 * settings the agent sets for itself; without one, the agent's whole style.
 */
export function configOf(agent: Omit<LockedAgent, 'id' | 'status' | 'updatedAt'>) {
  return {
    name: agent.name,
    purpose: agent.purpose,
    provider: agent.provider,
    model: agent.model,
    temperature: agent.temperature,
    maxTokens: agent.maxTokens,
    dailyBudgetPence: agent.dailyBudgetPence,
    promptHash: promptHash(agent.systemPrompt),
    voiceId: agent.voiceId,
    replyStyle: storedStyle(agent),
    maxToolCalls: agent.maxToolCalls,
    handoffOnFailure: agent.handoffOnFailure,
  };
}

/**
 * The voice and style a save leaves the agent with (D-230). `voiceId` omitted keeps the agent's
 * choice; a voice keeps the agent's own settings only when it stays on the same voice, and only
 * those that differ from the voice; leaving a voice for Custom keeps how the agent sounds.
 */
export async function nextVoice(
  tx: Tx,
  workspaceId: WorkspaceId,
  agent: LockedAgent,
  input: {
    voiceId?: string | null | undefined;
    voiceOverrides?: VoiceOverrides | undefined;
    replyStyle?: ReplyStyle | undefined;
  },
): Promise<Pick<LockedAgent, 'voiceId' | 'voiceOverrides' | 'replyStyle'>> {
  const chosen = input.voiceId === undefined ? agent.voiceId : input.voiceId;
  if (chosen === null) {
    return { voiceId: null, voiceOverrides: {}, replyStyle: input.replyStyle ?? agent.replyStyle };
  }
  const voice: StoredVoice | undefined = isId('voice', chosen)
    ? (await voicesById(tx, workspaceId, [chosen])).get(chosen)
    : undefined;
  if (!voice) throw invalid('voiceId', VOICE_COPY.unknown);
  const own =
    input.voiceOverrides ??
    (voice.id === agent.voiceId ? agent.voiceOverrides : ({} as VoiceOverrides));
  const replyStyle = applyVoice(voice.style, own);
  return {
    voiceId: voice.id,
    voiceOverrides: voiceOverridesFrom(voice.style, replyStyle),
    replyStyle,
  };
}

/**
 * Saves the Configuration tab (agents-pages §2.4, FR-42): applies to the next turn or step and
 * needs no flow change. Writes `agent.updated` with before and after, and the full prompt when it
 * changed (agents#9). Nothing changed: returns the agent and writes nothing. Needs `agents:write`.
 */
export async function updateAgent(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: UpdateAgentInput,
): Promise<AgentDetail> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(
    updateAgentSchema,
    input,
    'The agent could not be saved. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('agent.update', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        const agent = await lockAgent(tx, workspaceId, agentId);
        assertUnchangedSince(agent, parsed.expectedUpdatedAt);
        const next = {
          name: parsed.name,
          purpose: parsed.purpose || AGENT_DEFAULTS.purpose,
          provider: parsed.provider,
          model: parsed.model,
          systemPrompt: parsed.systemPrompt,
          temperature: parsed.temperature,
          maxTokens: parsed.maxTokens,
          dailyBudgetPence: parsed.dailyBudgetPence,
          // D-222, D-230: a save without a style or voice keeps the agent's.
          ...(await nextVoice(tx, workspaceId, agent, parsed)),
          // D-267: a save without it keeps the agent's tool calls per turn.
          maxToolCalls: parsed.maxToolCalls ?? agent.maxToolCalls,
          // D-277: a save without the switch keeps the agent's.
          handoffOnFailure: parsed.handoffOnFailure ?? agent.handoffOnFailure,
        };
        const modelChanged = next.provider !== agent.provider || next.model !== agent.model;
        if (modelChanged) {
          await assertModelChoice(tx, tenant.orgId, next.provider, next.model, true);
        }
        const before = configOf(agent);
        const after = configOf(next);
        const promptChanged = next.systemPrompt !== agent.systemPrompt;
        if (JSON.stringify(before) === JSON.stringify(after) && !promptChanged) {
          return detailOrThrow(tx, workspaceId, agentId);
        }
        const { voiceOverrides: _own, ...columns } = next;
        await tx
          .update(agents)
          .set({ ...columns, replyStyle: storedStyle(next) })
          .where(eq(agents.id, agentId));
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.updated',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${next.name} configuration updated${
            modelChanged ? ` (model ${agent.model} → ${next.model})` : ''
          }`,
          payload: {
            before,
            after,
            ...(promptChanged
              ? { systemPrompt: { before: agent.systemPrompt, after: next.systemPrompt } }
              : {}),
          },
        });
        await recordAgentVersion(tx, tenant, {
          workspaceId,
          agentId,
          change: 'configuration',
          note: parsed.note,
        });
        return detailOrThrow(tx, workspaceId, agentId);
      }),
    ),
  );
}

const added = <T>(next: T[], current: T[]) => next.filter((x) => !current.includes(x));

/**
 * Saves the Access and knowledge tab as one set (agents-pages §2.5): contracts it may call,
 * knowledge it can read and events it listens to. Newly granted high-risk contracts need
 * `confirmHighRisk`; deprecated contracts cannot be newly granted. Writes one `agent.permissions`
 * (nothing when nothing changed). Needs `agents:write`.
 */
export async function setAgentAccess(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: SetAgentAccessInput,
  deps: AgentDeps = {},
): Promise<AgentDetail> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(setAgentAccessSchema, input, 'The access could not be saved.');
  const { tenant } = actor;
  return span('agent.access', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await lockAgent(tx, workspaceId, agentId);
      assertUnchangedSince(agent, parsed.expectedUpdatedAt);
      const current = await detailOrThrow(tx, workspaceId, agentId);
      const changed = await replaceAccess(tx, tenant, workspaceId, agent, current, parsed, deps);
      if (!changed) return current;
      await recordAgentVersion(tx, tenant, {
        workspaceId,
        agentId,
        change: 'access',
        note: parsed.note,
      });
      return detailOrThrow(tx, workspaceId, agentId);
    }),
  );
}

/** The access set an agent has, as the Access tab edits it. */
export interface AccessSet {
  contracts: { id: string; name: string }[];
  knowledgeSourceIds: string[];
  subscribes: string[];
}

/**
 * Replaces an agent's access set (either kind, D-257) and writes one `agent.permissions`; false
 * when nothing changed (nothing written). Runs in the caller's transaction, with the agent locked.
 */
export async function replaceAccess(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  agent: { id: AgentId; name: string; status: 'active' | 'paused' },
  current: AccessSet,
  parsed: {
    contractIds: string[];
    knowledgeSourceIds: string[];
    subscribes: string[];
    confirmHighRisk?: boolean | undefined;
  },
  deps: AgentDeps = {},
): Promise<boolean> {
  const agentId = agent.id;
  const knowledge = deps.knowledge ?? workspaceKnowledgeSources;
  const currentContractIds = current.contracts.map((c) => c.id);

  const chosen = await contractsById(tx, workspaceId, parsed.contractIds);
  const grantedIds = added(parsed.contractIds, currentContractIds);
  const revokedIds = added(currentContractIds, parsed.contractIds);
  const granted = grantedIds.map((id) => chosen.get(id) as ContractChoice);
  const revoked = current.contracts.filter((c) => revokedIds.includes(c.id));
  const highRisk = checkNewGrants(granted, parsed.confirmHighRisk);

  const knowledgeAdded = added(parsed.knowledgeSourceIds, current.knowledgeSourceIds);
  const knowledgeRemoved = added(current.knowledgeSourceIds, parsed.knowledgeSourceIds);
  if (knowledgeAdded.length > 0) {
    const catalogue = new Set((await knowledge.list(tx, workspaceId)).map((s) => s.id));
    if (knowledgeAdded.some((id) => !catalogue.has(id))) {
      throw invalid('knowledgeSourceIds', AGENT_COPY.knowledgeUnknown);
    }
  }
  const subscribed = added(parsed.subscribes, current.subscribes);
  const unsubscribed = added(current.subscribes, parsed.subscribes);

  const changes =
    grantedIds.length +
    revokedIds.length +
    knowledgeAdded.length +
    knowledgeRemoved.length +
    subscribed.length +
    unsubscribed.length;
  if (changes === 0) return false;

  const owner = { orgId: tenant.orgId, workspaceId };
  if (revokedIds.length > 0) {
    await tx
      .delete(agentContracts)
      .where(
        and(
          eq(agentContracts.agentId, agentId),
          inArray(agentContracts.contractId, revokedIds as ContractId[]),
        ),
      );
  }
  if (granted.length > 0) {
    await tx.insert(agentContracts).values(
      granted.map((c) => ({
        agentId,
        contractId: c.id,
        ...owner,
        grantedBy: userOf(tenant),
      })),
    );
  }
  if (knowledgeRemoved.length > 0) {
    await tx
      .delete(agentKnowledge)
      .where(
        and(
          eq(agentKnowledge.agentId, agentId),
          inArray(agentKnowledge.sourceId, knowledgeRemoved as KnowledgeSourceId[]),
        ),
      );
  }
  if (knowledgeAdded.length > 0) {
    await tx.insert(agentKnowledge).values(
      knowledgeAdded.map((sourceId) => ({
        agentId,
        sourceId: sourceId as KnowledgeSourceId,
        ...owner,
        grantedBy: userOf(tenant),
      })),
    );
  }
  if (unsubscribed.length > 0) {
    await tx
      .delete(agentSubscriptions)
      .where(
        and(
          eq(agentSubscriptions.agentId, agentId),
          inArray(agentSubscriptions.eventName, unsubscribed),
        ),
      );
  }
  if (subscribed.length > 0) {
    await tx.insert(agentSubscriptions).values(
      subscribed.map((eventName) => ({
        agentId,
        eventName,
        ...owner,
        createdBy: userOf(tenant),
      })),
    );
  }
  // Moves updated_at, so an editor holding the old value sees the change (D-120).
  await tx.update(agents).set({ status: agent.status }).where(eq(agents.id, agentId));

  const parts = [
    granted.length > 0 ? `granted ${granted.map((c) => c.name).join(', ')}` : '',
    revoked.length > 0 ? `revoked ${revoked.map((c) => c.name).join(', ')}` : '',
  ].filter(Boolean);
  await append(tx, tenant, {
    workspaceId,
    type: 'agent.permissions',
    actor: tenant.actor,
    subject: { kind: 'agent', id: agentId },
    summary: `${agent.name} access changed: ${
      parts.length > 0 ? parts.join('; ') : 'knowledge or subscriptions'
    }`,
    payload: {
      contracts: { granted: granted.map(ref), revoked: revoked.map(ref) },
      knowledge: { added: knowledgeAdded, removed: knowledgeRemoved },
      subscribes: { added: subscribed, removed: unsubscribed },
      ...(highRisk ? { confirmedHighRisk: true } : {}),
    },
  });
  return true;
}

/**
 * Pauses or activates an agent of the given kind (D-25, D-257) and writes `agent.paused` or
 * `agent.activated`; `read` loads what the caller returns, in the same transaction. A model-driven
 * agent needs its provider connected to activate; a Jev needs nothing.
 */
export async function setAgentStatus<T>(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  status: 'active' | 'paused',
  kind: AgentKind,
  read: (tx: Tx, agentId: AgentId) => Promise<T>,
): Promise<T> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const { tenant } = actor;
  const pausing = status === 'paused';
  return span(
    pausing ? 'agent.pause' : 'agent.activate',
    { orgId: tenant.orgId, workspaceId },
    () =>
      withTenant(tenant, async (tx) => {
        const agent = await lockAnyAgent(tx, workspaceId, agentId, kind);
        if (agent.status === status) {
          throw new Conflict(pausing ? AGENT_COPY.alreadyPaused : AGENT_COPY.alreadyActive);
        }
        if (
          !pausing &&
          agent.provider !== null &&
          !(await connectedProviders(tx, tenant.orgId)).has(agent.provider)
        ) {
          throw invalid('model', AGENT_COPY.providerDisconnected(PROVIDER_LABELS[agent.provider]));
        }
        // D-307: a decision agent activates only while its engine is set up.
        const engine = decisionEngineOfKind(agent.kind);
        if (!pausing && engine) await assertDecisionEngineOn(tx, tenant.orgId, engine);
        await tx.update(agents).set({ status }).where(eq(agents.id, agentId));
        await append(tx, tenant, {
          workspaceId,
          type: pausing ? 'agent.paused' : 'agent.activated',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${agent.name} ${pausing ? 'paused' : 'activated'}`,
          payload:
            agent.kind === 'jev'
              ? { kind: 'jev' }
              : { provider: agent.provider, model: agent.model },
        });
        return read(tx, agentId);
      }),
  );
}

function setStatus(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  status: 'active' | 'paused',
): Promise<AgentDetail> {
  return setAgentStatus(actor, workspaceId, agentId, status, 'llm', (tx, id) =>
    detailOrThrow(tx, workspaceId, id),
  );
}

/** Pauses an agent (agents-pages §2.1, D-25): it ignores new events; its steps fail and retry. */
export function pauseAgent(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentDetail> {
  return setStatus(actor, workspaceId, agentId, 'paused');
}

/** Activates a paused agent; its provider must be connected (D-120). */
export function activateAgent(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentDetail> {
  return setStatus(actor, workspaceId, agentId, 'active');
}

/** What a delete removed (D-12, D-120). */
export interface DeletedAgent {
  id: string;
  name: string;
  usedByFlows: { id: string; name: string }[];
}

/**
 * Deletes an agent (D-12): typed confirmation of its name; a soft delete that keeps turns, steps
 * and the ledger resolving, and removes its contract grants, knowledge and subscriptions so it can
 * never be reached again. Flows that use it then fail validation. Needs `agents:write`.
 */
export async function deleteAgent(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: DeleteAgentInput,
  deps: AgentDeps = {},
): Promise<DeletedAgent> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const { confirmName } = parseInput(deleteAgentSchema, input, 'Type the agent name to confirm.');
  const now = (deps.now ?? (() => new Date()))();
  const { tenant } = actor;
  return span('agent.delete', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      // Either kind (D-257): a Jev is deleted the same way.
      const agent = await lockAnyAgent(tx, workspaceId, agentId);
      if (confirmName.trim() !== agent.name) {
        throw invalid('confirmName', AGENT_COPY.confirmName(agent.name));
      }
      const usedByFlows = await flowsUsingAgent(tx, workspaceId, agentId);
      const contractsRevoked = await tx
        .delete(agentContracts)
        .where(eq(agentContracts.agentId, agentId))
        .returning({ id: agentContracts.contractId });
      const knowledgeRemoved = await tx
        .delete(agentKnowledge)
        .where(eq(agentKnowledge.agentId, agentId))
        .returning({ id: agentKnowledge.sourceId });
      const subscriptionsRemoved = await tx
        .delete(agentSubscriptions)
        .where(eq(agentSubscriptions.agentId, agentId))
        .returning({ name: agentSubscriptions.eventName });
      // D-230: a deleted agent keeps how it sounded as its own style and lets go of its voice,
      // so the voice can still be deleted later (a deleted agent never changes again, D-12).
      // A Jev has no style (D-257).
      const kept =
        agent.kind === 'llm' ? (await lockAgent(tx, workspaceId, agentId)).replyStyle : null;
      await tx
        .update(agents)
        .set({
          deletedAt: now.toISOString(),
          deletedBy: userOf(tenant),
          voiceId: null,
          ...(kept ? { replyStyle: { ...kept } } : {}),
        })
        .where(eq(agents.id, agentId));
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.deleted',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agentId },
        summary: `${agent.name} deleted`,
        payload: {
          usedByFlows: usedByFlows.map((f) => f.id),
          contractsRevoked: contractsRevoked.map((c) => c.id).sort(),
          knowledgeRemoved: knowledgeRemoved.map((k) => k.id).sort(),
          subscriptionsRemoved: subscriptionsRemoved.map((s) => s.name).sort(),
        },
      });
      return { id: agentId, name: agent.name, usedByFlows };
    }),
  );
}
