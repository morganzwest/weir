// Agent history (D-261): the History tab's list of versions, the field-by-field comparison of two
// versions, and restore, which makes a new version with an earlier version's configuration. Every
// member reads the history; restore needs `agents:write`. Every database access goes through
// withTenant() (golden rule 1) and restore writes its ledger entries in the same transaction
// (golden rule 3). Change notes may name people (D-95): they are shown here, never in the ledger.

import {
  type AgentId,
  agents,
  agentVersions,
  type ContractId,
  contracts,
  type OrgId,
  schema,
  type Tx,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  AGENT_DEFAULTS,
  AGENT_VERSION_COPY,
  AGENT_VERSION_LIMITS,
  type AgentDiffEntry,
  type AgentKind,
  type AgentSnapshot,
  type AgentVersionChange,
  Conflict,
  diffAgentSnapshots,
  type JevAgentSnapshot,
  type LlmAgentSnapshot,
  NotFound,
  type ProviderId,
  type RestoreAgentVersionInput,
  readAgentSnapshot,
  restoreAgentVersionSchema,
  sameAgentSnapshot,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import { checkRules, grantedFields, jevConfigOf } from './jev';
import { workspaceKnowledgeSources } from './knowledge';
import {
  type AgentDeps,
  assertUnchangedSince,
  configOf,
  lockAnyAgent,
  nameConflicts,
  ref,
  replaceAccess,
} from './manage';
import { assertModelChoice } from './models';
import { buildAgentSnapshot, recordAgentVersion } from './versions';
import { voicesById } from './voice-store';

const { members, users } = schema;

/** One version as the History tab lists it. */
export interface AgentVersionRow {
  version: number;
  change: AgentVersionChange;
  note: string | null;
  restoredFrom: number | null;
  /** The agent a copy was made from (its name now; it may since be deleted). */
  source: { id: string; name: string } | null;
  /** The author's name; null for the migration's version 1 or a removed member. */
  author: string | null;
  createdAt: string;
}

export interface AgentHistory {
  agentId: string;
  kind: AgentKind;
  /** The newest version (the configuration turns and steps use now); null before the first. */
  current: number | null;
  /** The agent's `updated_at`, for restore's optimistic concurrency (D-120). */
  updatedAt: string;
  /** Newest first, at most AGENT_VERSION_LIMITS.historyMax. */
  versions: AgentVersionRow[];
}

/** Names of the workspace's members among these user IDs (others are left out). */
async function memberNames(tx: Tx, userIds: string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await tx
    .selectDistinct({ id: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(inArray(members.userId, userIds as never[]));
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function agentOrThrow(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const [agent] = await tx
    .select({ id: agents.id, kind: agents.kind, updatedAt: agents.updatedAt })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  if (!agent) throw new NotFound(AGENT_COPY.notFound);
  return agent;
}

/** The History tab (D-261): the agent's versions, newest first. Every member reads it. */
export async function getAgentHistory(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentHistory> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  const { tenant } = reader;
  return span('agent.history', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await agentOrThrow(tx, workspaceId, agentId);
      const rows = await tx
        .select({
          version: agentVersions.version,
          change: agentVersions.change,
          note: agentVersions.note,
          restoredFrom: agentVersions.restoredFrom,
          sourceAgentId: agentVersions.sourceAgentId,
          createdBy: agentVersions.createdBy,
          createdAt: agentVersions.createdAt,
        })
        .from(agentVersions)
        .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.workspaceId, workspaceId)))
        .orderBy(desc(agentVersions.version))
        .limit(AGENT_VERSION_LIMITS.historyMax);
      const authorIds = [...new Set(rows.flatMap((r) => (r.createdBy ? [r.createdBy] : [])))];
      const authors = await memberNames(tx, authorIds);
      const sourceIds = [
        ...new Set(rows.flatMap((r) => (r.sourceAgentId ? [r.sourceAgentId] : []))),
      ];
      const sources =
        sourceIds.length === 0
          ? []
          : await tx
              .select({ id: agents.id, name: agents.name })
              .from(agents)
              .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, sourceIds)));
      const sourceName = new Map(sources.map((s) => [s.id, s.name]));
      return {
        agentId: agent.id,
        kind: agent.kind,
        current: rows[0]?.version ?? null,
        updatedAt: agent.updatedAt,
        versions: rows.map((row) => ({
          version: row.version,
          change: row.change,
          note: row.note,
          restoredFrom: row.restoredFrom,
          source: row.sourceAgentId
            ? { id: row.sourceAgentId, name: sourceName.get(row.sourceAgentId) ?? '' }
            : null,
          author: row.createdBy ? (authors.get(row.createdBy) ?? null) : null,
          createdAt: row.createdAt,
        })),
      };
    }),
  );
}

async function snapshotOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  version: number,
): Promise<AgentSnapshot> {
  const [row] = await tx
    .select({ snapshot: agentVersions.snapshot })
    .from(agentVersions)
    .where(
      and(
        eq(agentVersions.agentId, agentId),
        eq(agentVersions.workspaceId, workspaceId),
        eq(agentVersions.version, version),
      ),
    );
  if (!row) throw new NotFound(AGENT_VERSION_COPY.versionMissing);
  const snapshot = readAgentSnapshot(row.snapshot);
  if (!snapshot) throw new Conflict(AGENT_VERSION_COPY.versionUnreadable);
  return snapshot;
}

export interface AgentVersionComparison {
  from: number;
  to: number;
  /** Empty when both versions have the same configuration. */
  entries: AgentDiffEntry[];
}

/**
 * What changed from version `from` to version `to` (either order), setting by setting, the
 * prompt as a text diff (D-261). Every member reads it.
 */
export async function compareAgentVersions(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  from: number,
  to: number,
): Promise<AgentVersionComparison> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  for (const version of [from, to]) {
    if (!Number.isInteger(version) || version < 1) {
      throw new NotFound(AGENT_VERSION_COPY.versionMissing);
    }
  }
  const { tenant } = reader;
  return span('agent.compare_versions', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      await agentOrThrow(tx, workspaceId, agentId);
      const before = await snapshotOf(tx, workspaceId, agentId, from);
      const after = await snapshotOf(tx, workspaceId, agentId, to);
      return { from, to, entries: diffAgentSnapshots(before, after) };
    }),
  );
}

/** What restoring a version would do, for the confirmation (D-261). */
export interface AgentRestorePreview {
  version: number;
  /** The newest version now. */
  current: number | null;
  /** What changes from the current configuration to the restored one. */
  entries: AgentDiffEntry[];
  /** High-risk contracts granted again: the restore needs `confirmHighRisk` (FR-32). */
  highRiskContracts: string[];
  /** Grants not restored: the contract is deprecated (and not granted now) or gone. */
  skippedContracts: string[];
  /** Knowledge sources not restored: removed since. */
  skippedKnowledge: string[];
}

export interface RestoredAgentVersion {
  /** The new version, with the configuration of `restoredFrom`. */
  version: number;
  restoredFrom: number;
  skippedContracts: string[];
  skippedKnowledge: string[];
}

interface RestorePlan {
  target: AgentSnapshot;
  current: AgentSnapshot;
  currentVersion: number | null;
  /** Contracts that will be granted after the restore (restorable ones of the target). */
  contracts: { id: string; name: string; risk: string }[];
  knowledgeSourceIds: string[];
  skippedContracts: { id: string; name: string }[];
  skippedKnowledge: { id: string; name: string }[];
}

/** The target version, the current configuration and which parts of the target can be restored. */
async function planRestore(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  kind: AgentKind,
  version: number,
  deps: AgentDeps,
): Promise<RestorePlan> {
  const target = await snapshotOf(tx, workspaceId, agentId, version);
  const currentInput = await buildAgentSnapshot(tx, workspaceId, agentId);
  const current = currentInput ? readAgentSnapshot(currentInput) : null;
  if (target.kind !== kind || !current || current.kind !== kind) {
    throw new Conflict(AGENT_VERSION_COPY.versionUnreadable);
  }
  const [latest] = await tx
    .select({ version: agentVersions.version })
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agentId))
    .orderBy(desc(agentVersions.version))
    .limit(1);
  const targetIds = target.contracts.map((c) => c.id);
  const found =
    targetIds.length === 0
      ? []
      : await tx
          .select({
            id: contracts.id,
            name: contracts.name,
            risk: contracts.risk,
            status: contracts.status,
          })
          .from(contracts)
          .where(
            and(
              eq(contracts.workspaceId, workspaceId),
              inArray(contracts.id, targetIds as ContractId[]),
            ),
          );
  // A deprecated contract is never granted again (FR-32), but a grant it still has stays.
  const grantedNow = new Set(current.contracts.map((c) => c.id));
  const restorable = new Map(
    found
      .filter((c) => c.status === 'active' || grantedNow.has(c.id))
      .map((c) => [c.id as string, c] as const),
  );
  let knowledgeSourceIds: string[] = [];
  let skippedKnowledge: { id: string; name: string }[] = [];
  if (target.kind === 'llm' && target.knowledge.length > 0) {
    const listed = await (deps.knowledge ?? workspaceKnowledgeSources).list(tx, workspaceId);
    const catalogue = new Set(listed.map((s) => s.id));
    knowledgeSourceIds = target.knowledge.filter((k) => catalogue.has(k.id)).map((k) => k.id);
    skippedKnowledge = target.knowledge.filter((k) => !catalogue.has(k.id));
  }
  return {
    target,
    current,
    currentVersion: latest?.version ?? null,
    contracts: target.contracts.flatMap((c) => {
      const contract = restorable.get(c.id);
      return contract ? [{ id: c.id, name: contract.name, risk: contract.risk }] : [];
    }),
    knowledgeSourceIds,
    skippedContracts: target.contracts.filter((c) => !restorable.has(c.id)),
    skippedKnowledge,
  };
}

/**
 * What restoring `version` would change, for the confirmation dialog: the diff from the current
 * configuration, high-risk contracts it grants again (FR-32) and what it cannot restore. Needs
 * `agents:write`, as the restore does.
 */
export async function previewAgentRestore(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  version: number,
  deps: AgentDeps = {},
): Promise<AgentRestorePreview> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  if (!Number.isInteger(version) || version < 1) {
    throw new NotFound(AGENT_VERSION_COPY.versionMissing);
  }
  const { tenant } = actor;
  return span('agent.restore_preview', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await agentOrThrow(tx, workspaceId, agentId);
      const plan = await planRestore(tx, workspaceId, agentId, agent.kind, version, deps);
      const grantedNow = new Set(plan.current.contracts.map((c) => c.id));
      return {
        version,
        current: plan.currentVersion,
        entries: diffAgentSnapshots(plan.current, plan.target),
        highRiskContracts: plan.contracts
          .filter((c) => c.risk === 'high' && !grantedNow.has(c.id))
          .map((c) => c.name),
        skippedContracts: plan.skippedContracts.map((c) => c.name),
        skippedKnowledge: plan.skippedKnowledge.map((k) => k.name),
      };
    }),
  );
}

/**
 * Restores an earlier version (D-261): applies its configuration (settings or rules, reply style,
 * knowledge, grants and subscriptions) and records it as a new version, so the history keeps
 * every step. A deprecated contract is not granted again and a removed knowledge source is
 * skipped; a high-risk contract granted again needs `confirmHighRisk` (FR-32); a model must still
 * be a priced chat model of a connected provider; a Jev's rules must still fit its grants and
 * subscriptions. Writes `agent.updated` naming the version restored from, and
 * `agent.permissions` when the access changed. Needs `agents:write`.
 */
export async function restoreAgentVersion(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: RestoreAgentVersionInput,
  deps: AgentDeps = {},
): Promise<RestoredAgentVersion> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(restoreAgentVersionSchema, input, 'The version could not be restored.');
  const { tenant } = actor;
  return span('agent.restore_version', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        const locked = await lockAnyAgent(tx, workspaceId, agentId);
        assertUnchangedSince(locked, parsed.expectedUpdatedAt);
        const plan = await planRestore(tx, workspaceId, agentId, locked.kind, parsed.version, deps);
        const { target, current } = plan;
        if (sameAgentSnapshot(current, target)) {
          throw new Conflict(AGENT_VERSION_COPY.sameAsCurrent(parsed.version));
        }
        const ledgerChange =
          target.kind === 'llm' && current.kind === 'llm'
            ? await restoreSettings(tx, tenant.orgId, workspaceId, agentId, current, target, deps)
            : await restoreRules(
                tx,
                agentId,
                current as JevAgentSnapshot,
                target as JevAgentSnapshot,
              );
        await replaceAccess(
          tx,
          tenant,
          workspaceId,
          { id: agentId, name: target.name, status: locked.status },
          {
            contracts: current.contracts,
            knowledgeSourceIds: current.knowledge.map((k) => k.id),
            subscribes: current.subscribes,
          },
          {
            contractIds: plan.contracts.map((c) => c.id),
            knowledgeSourceIds: plan.knowledgeSourceIds,
            subscribes: target.subscribes,
            confirmHighRisk: parsed.confirmHighRisk,
          },
          deps,
        );
        if (target.kind === 'jev') {
          checkRules(
            target.rules,
            target.subscribes,
            await grantedFields(
              tx,
              workspaceId,
              plan.contracts.map((c) => c.name),
            ),
          );
        }
        const recorded = await recordAgentVersion(tx, tenant, {
          workspaceId,
          agentId,
          change: 'restored',
          note: parsed.note,
          restoredFrom: parsed.version,
        });
        // Every difference was skipped, so nothing changed: roll back and say so.
        if (!recorded?.created) {
          throw new Conflict(AGENT_VERSION_COPY.sameAsCurrent(parsed.version));
        }
        const skipped = plan.skippedContracts.length > 0 || plan.skippedKnowledge.length > 0;
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.updated',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${target.name} restored to the configuration of version ${parsed.version}`,
          payload: {
            ...ledgerChange,
            restoredFrom: parsed.version,
            version: recorded.version,
            ...(skipped
              ? {
                  skipped: {
                    contracts: plan.skippedContracts.map(ref),
                    knowledge: plan.skippedKnowledge.map((k) => k.id),
                  },
                }
              : {}),
          },
        });
        return {
          version: recorded.version,
          restoredFrom: parsed.version,
          skippedContracts: plan.skippedContracts.map((c) => c.name),
          skippedKnowledge: plan.skippedKnowledge.map((k) => k.name),
        };
      }),
    ),
  );
}

/** Restores a model-driven agent's settings; the `agent.updated` before and after (D-120). */
export async function restoreSettings(
  tx: Tx,
  orgId: OrgId,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  current: LlmAgentSnapshot,
  target: LlmAgentSnapshot,
  deps: AgentDeps,
) {
  const voice = target.voice
    ? (await voicesById(tx, workspaceId, [target.voice.id])).get(target.voice.id)
    : undefined;
  const next = {
    name: target.name,
    purpose: target.purpose,
    provider: target.provider as ProviderId,
    model: target.model,
    systemPrompt: target.systemPrompt,
    temperature: target.temperature,
    maxTokens: target.maxTokens,
    dailyBudgetPence: target.dailyBudgetPence,
    // D-267: a version made before the setting keeps the agent's current one.
    maxToolCalls: target.maxToolCalls ?? current.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
    // D-277: likewise for the hand-off switch (on by default).
    handoffOnFailure: target.handoffOnFailure ?? current.handoffOnFailure ?? true,
    replyStyle: target.replyStyle,
    // D-230: back on the version's voice, with its own settings over it, while the voice still
    // exists; otherwise the style it had then becomes its own, as when a voice is deleted.
    voiceId: voice ? voice.id : null,
    voiceOverrides: voice ? target.voiceOverrides : {},
  };
  if (next.provider !== current.provider || next.model !== current.model) {
    await assertModelChoice(
      tx,
      orgId,
      next.provider,
      next.model,
      deps.requireConnectedProvider ?? true,
    );
  }
  const { voiceOverrides, ...columns } = next;
  await tx
    .update(agents)
    .set({
      ...columns,
      replyStyle: next.voiceId ? { ...voiceOverrides } : { ...next.replyStyle },
    })
    .where(eq(agents.id, agentId));
  const before = configOf({
    ...current,
    provider: current.provider as ProviderId,
    maxToolCalls: current.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
    handoffOnFailure: current.handoffOnFailure ?? true,
    voiceId: (current.voice?.id ?? null) as VoiceId | null,
    voiceOverrides: current.voice ? current.voiceOverrides : {},
  });
  const after = configOf(next);
  return {
    before,
    after,
    ...(current.systemPrompt !== next.systemPrompt
      ? { systemPrompt: { before: current.systemPrompt, after: next.systemPrompt } }
      : {}),
  };
}

/** Restores a Jev's name, purpose and rules; the `agent.updated` before and after (D-256). */
async function restoreRules(
  tx: Tx,
  agentId: AgentId,
  current: JevAgentSnapshot,
  target: JevAgentSnapshot,
) {
  await tx
    .update(agents)
    .set({
      name: target.name,
      purpose: target.purpose,
      jevRules: target.rules as unknown as Record<string, unknown>,
    })
    .where(eq(agents.id, agentId));
  return { kind: 'jev', before: jevConfigOf(current), after: jevConfigOf(target) };
}
