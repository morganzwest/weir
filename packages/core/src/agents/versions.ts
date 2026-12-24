// Agent versions (D-261): the snapshot of an agent's configuration and the one function that
// records a new version. Every service that changes what a turn or step of an agent reads (its
// settings or rules, reply style, budget, knowledge, contract grants or subscriptions) calls
// recordAgentVersion() in the same transaction, after the change, which also queues the agent's
// tests when "Run tests after each change" is on (D-290). It imports no other agent service but
// the test suites (which import none), so every service can import it.

import {
  type AgentId,
  agentContracts,
  agentKnowledge,
  agentSubscriptions,
  agents,
  agentVersions,
  agentVoices,
  contracts,
  knowledgeSources,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  type AgentSnapshot,
  type AgentSnapshotInput,
  type AgentVersionChange,
  readAgentSnapshot,
  readJevRules,
  readVoiceOverrides,
  resolveReplyStyle,
  sameAgentSnapshot,
} from '@weir/schemas';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { runAgentTestsAfterChange } from './tests';

/**
 * The agent's configuration as one snapshot (agentSnapshotSchema), read in the caller's
 * transaction; null when the agent is deleted or not in the workspace. Lists are ordered by name
 * (subscriptions by event), as the migration's backfill builds them (0047_agent_versions.sql).
 */
export async function buildAgentSnapshot(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentSnapshotInput | null> {
  const [agent] = await tx
    .select({
      kind: agents.kind,
      name: agents.name,
      purpose: agents.purpose,
      provider: agents.provider,
      model: agents.model,
      systemPrompt: agents.systemPrompt,
      temperature: agents.temperature,
      maxTokens: agents.maxTokens,
      dailyBudgetPence: agents.dailyBudgetPence,
      replyStyle: agents.replyStyle,
      maxToolCalls: agents.maxToolCalls,
      handoffOnFailure: agents.handoffOnFailure,
      voiceId: agents.voiceId,
      voiceName: agentVoices.name,
      voiceStyle: agentVoices.style,
      jevRules: agents.jevRules,
    })
    .from(agents)
    .leftJoin(
      agentVoices,
      and(eq(agentVoices.id, agents.voiceId), eq(agentVoices.workspaceId, agents.workspaceId)),
    )
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  if (!agent) return null;
  // One after another: a transaction is one connection, and pg refuses overlapping queries.
  const granted = await tx
    .select({ id: contracts.id, name: contracts.name })
    .from(agentContracts)
    .innerJoin(contracts, eq(contracts.id, agentContracts.contractId))
    .where(eq(agentContracts.agentId, agentId))
    .orderBy(asc(contracts.name), asc(contracts.id));
  const knowledge = await tx
    .select({ id: knowledgeSources.id, name: knowledgeSources.name })
    .from(agentKnowledge)
    .innerJoin(knowledgeSources, eq(knowledgeSources.id, agentKnowledge.sourceId))
    .where(and(eq(agentKnowledge.agentId, agentId), isNull(knowledgeSources.deletedAt)))
    .orderBy(asc(knowledgeSources.name), asc(knowledgeSources.id));
  const subscribed = await tx
    .select({ name: agentSubscriptions.eventName })
    .from(agentSubscriptions)
    .where(eq(agentSubscriptions.agentId, agentId))
    .orderBy(asc(agentSubscriptions.eventName));
  const links = {
    contracts: granted,
    knowledge,
    subscribes: subscribed.map((s) => s.name),
  };
  if (agent.kind === 'jev') {
    return {
      kind: 'jev',
      name: agent.name,
      purpose: agent.purpose,
      rules: readJevRules(agent.jevRules),
      ...links,
    };
  }
  // `agents_kind_fields_check` keeps every model setting of an `llm` row set (D-257).
  return {
    kind: 'llm',
    name: agent.name,
    purpose: agent.purpose,
    provider: agent.provider ?? '',
    model: agent.model ?? '',
    systemPrompt: agent.systemPrompt ?? '',
    temperature: agent.temperature ?? 0,
    maxTokens: agent.maxTokens ?? 0,
    dailyBudgetPence: agent.dailyBudgetPence ?? 0,
    maxToolCalls: agent.maxToolCalls,
    handoffOnFailure: agent.handoffOnFailure,
    // D-230: the style it replies with, and the voice and own settings that make it.
    replyStyle: resolveReplyStyle(agent.voiceStyle, agent.replyStyle),
    voice:
      agent.voiceId && agent.voiceName !== null
        ? { id: agent.voiceId, name: agent.voiceName }
        : null,
    voiceOverrides: agent.voiceId ? readVoiceOverrides(agent.replyStyle) : {},
    ...links,
  };
}

/** The agent's newest version, or null before its first. Runs in the caller's transaction. */
async function latestAgentVersion(
  tx: Tx,
  agentId: AgentId,
): Promise<{ version: number; snapshot: AgentSnapshot | null } | null> {
  const [row] = await tx
    .select({ version: agentVersions.version, snapshot: agentVersions.snapshot })
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agentId))
    .orderBy(desc(agentVersions.version))
    .limit(1);
  return row ? { version: row.version, snapshot: readAgentSnapshot(row.snapshot) } : null;
}

export interface RecordAgentVersionInput {
  workspaceId: WorkspaceId;
  agentId: AgentId;
  /** What made it (`initial` is only written by the migration). */
  change: Exclude<AgentVersionChange, 'initial'>;
  /** The optional change note; may name people, so it is never copied to the ledger (D-95). */
  note?: string | undefined;
  /** For `restored`: the version whose configuration it has. */
  restoredFrom?: number;
  /** For `duplicated`: the agent it was copied from. */
  sourceAgentId?: AgentId;
}

export interface RecordedAgentVersion {
  version: number;
  /** False when the configuration had not changed, so no version was added. */
  created: boolean;
  snapshot: AgentSnapshotInput;
}

/**
 * Records the agent's configuration as its next version (D-261), in the caller's transaction,
 * after the change and with the change's ledger entry. THE one place a version is created: every
 * service that changes an agent calls this, so anything that must follow a new version (lane M:
 * agent test suites) hooks in here, once.
 *
 * Locks the agent row (FOR UPDATE), so two changes to one agent number their versions one after
 * the other. A change that leaves the configuration as the newest version has it adds nothing
 * (`created: false`), except a new agent or a copy, which always gets its version 1. Null when the
 * agent is deleted or not in the workspace: there is nothing to version.
 */
export async function recordAgentVersion(
  tx: Tx,
  tenant: TenantCtx,
  input: RecordAgentVersionInput,
): Promise<RecordedAgentVersion | null> {
  const [locked] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.workspaceId, input.workspaceId),
        isNull(agents.deletedAt),
      ),
    )
    .for('update');
  if (!locked) return null;
  const snapshot = await buildAgentSnapshot(tx, input.workspaceId, input.agentId);
  if (!snapshot) return null;
  const latest = await latestAgentVersion(tx, input.agentId);
  const always = input.change === 'created' || input.change === 'duplicated';
  const current = readAgentSnapshot(snapshot);
  if (!always && latest?.snapshot && current && sameAgentSnapshot(latest.snapshot, current)) {
    return { version: latest.version, created: false, snapshot };
  }
  const version = (latest?.version ?? 0) + 1;
  await tx.insert(agentVersions).values({
    agentId: input.agentId,
    version,
    orgId: tenant.orgId,
    workspaceId: input.workspaceId,
    snapshot: snapshot as unknown as Record<string, unknown>,
    change: input.change,
    note: input.note ?? null,
    restoredFrom: input.change === 'restored' ? (input.restoredFrom ?? null) : null,
    sourceAgentId: input.change === 'duplicated' ? (input.sourceAgentId ?? null) : null,
    createdBy: tenant.userId ?? null,
  });
  // D-290: "Run tests after each change" tests the new version. A new agent or a copy has no
  // tests yet.
  if (!always) {
    await runAgentTestsAfterChange(tx, tenant, {
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      agentVersion: version,
    });
  }
  return { version, created: true, snapshot };
}
