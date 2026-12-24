// Reading agent drafts (D-322) inside the caller's withTenant() transaction: the stored draft, the
// draft as a run uses it (its settings with the agent's live knowledge, grants and subscriptions,
// and its reply style resolved against its voice now), and the Configuration tab's view of it.
// Shared by the draft services (drafts.ts), the Agent page (query.ts) and Shadow mode. It imports
// no other agent service but versions.ts, so every service can import it.

import {
  type AgentId,
  agentDrafts,
  agentVersions,
  schema,
  type Tx,
  type UserId,
  type VoiceId,
  type WorkspaceId,
} from '@weir/db';
import {
  AGENT_DEFAULTS,
  type AgentDiffEntry,
  agentDraftChanges,
  applyVoice,
  type LlmAgentSnapshot,
  type ProviderId,
  type ReplyStyle,
  readAgentSnapshot,
  type VoiceOverrides,
  withLiveAccess,
} from '@weir/schemas';
import { and, eq, max } from 'drizzle-orm';
import { buildAgentSnapshot } from './versions';
import { voicesById } from './voice-store';

const { members, users } = schema;

export interface StoredAgentDraft {
  baseVersion: number | null;
  /** The draft's settings; its access lists are whatever the agent had when it was saved. */
  snapshot: LlmAgentSnapshot;
  createdAt: string;
  updatedAt: string;
  updatedBy: UserId | null;
}

/** The agent's draft, or null; `lock` takes the row for the rest of the transaction. */
export async function readAgentDraft(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  options: { lock?: boolean } = {},
): Promise<StoredAgentDraft | null> {
  const query = tx
    .select({
      baseVersion: agentDrafts.baseVersion,
      snapshot: agentDrafts.snapshot,
      createdAt: agentDrafts.createdAt,
      updatedAt: agentDrafts.updatedAt,
      updatedBy: agentDrafts.updatedBy,
    })
    .from(agentDrafts)
    .where(and(eq(agentDrafts.agentId, agentId), eq(agentDrafts.workspaceId, workspaceId)));
  const [row] = options.lock ? await query.for('update') : await query;
  if (!row) return null;
  const snapshot = readAgentSnapshot(row.snapshot);
  // A draft that no longer reads as a model-driven agent is treated as none (never a crash).
  if (snapshot?.kind !== 'llm') return null;
  return { ...row, snapshot };
}

/** The agent's newest version number, or null before its first. */
export async function liveAgentVersion(tx: Tx, agentId: AgentId): Promise<number | null> {
  const [row] = await tx
    .select({ version: max(agentVersions.version) })
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agentId));
  return row?.version ?? null;
}

/** The live configuration as a parsed snapshot, or null when the agent is deleted. */
export async function liveAgentSnapshot(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const input = await buildAgentSnapshot(tx, workspaceId, agentId);
  return input ? readAgentSnapshot(input) : null;
}

/**
 * The draft as it runs (Shadow mode freezes this on the run): its settings with the agent's live
 * knowledge, grants and subscriptions, and its reply style from its voice as the voice is now
 * (D-230: a voice change reaches an agent from its next turn; a deleted voice leaves the style it
 * gave). Null when the agent has no draft or is deleted.
 */
export async function agentDraftForRun(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<{ snapshot: LlmAgentSnapshot; baseVersion: number | null } | null> {
  const draft = await readAgentDraft(tx, workspaceId, agentId);
  if (!draft) return null;
  const live = await liveAgentSnapshot(tx, workspaceId, agentId);
  if (!live) return null;
  const snapshot = withLiveAccess(draft.snapshot, live);
  const voiceId = snapshot.voice?.id as VoiceId | undefined;
  const voice = voiceId ? (await voicesById(tx, workspaceId, [voiceId])).get(voiceId) : undefined;
  return {
    snapshot: voice
      ? { ...snapshot, replyStyle: applyVoice(voice.style, snapshot.voiceOverrides) }
      : snapshot,
    baseVersion: draft.baseVersion,
  };
}

/** The Configuration tab's draft (D-322). */
export interface AgentDraftView {
  /** The live version the draft was started from. */
  baseVersion: number | null;
  /** The agent's newest version now. */
  liveVersion: number | null;
  /** The number publishing would give it now. */
  nextVersion: number;
  updatedAt: string;
  /** Who saved it last (a workspace member's name), or null. */
  updatedBy: string | null;
  /** The values the Configuration tab edits. */
  settings: {
    name: string;
    purpose: string;
    provider: ProviderId;
    model: string;
    systemPrompt: string;
    temperature: number;
    maxTokens: number;
    dailyBudgetPence: number;
    voice: { id: string; name: string } | null;
    voiceOverrides: VoiceOverrides;
    replyStyle: ReplyStyle;
    maxToolCalls: number;
    handoffOnFailure: boolean;
  };
  /** What it changes against the live configuration, as the History tab shows a diff. */
  changes: AgentDiffEntry[];
}

/** The draft for the Agent page, or null. Runs in the caller's transaction. */
export async function agentDraftView(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentDraftView | null> {
  const draft = await readAgentDraft(tx, workspaceId, agentId);
  if (!draft) return null;
  const run = await agentDraftForRun(tx, workspaceId, agentId);
  const live = await liveAgentSnapshot(tx, workspaceId, agentId);
  if (!run || !live) return null;
  const liveVersion = await liveAgentVersion(tx, agentId);
  const [author] = draft.updatedBy
    ? await tx
        .selectDistinct({ name: users.name })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(eq(members.userId, draft.updatedBy))
        .limit(1)
    : [];
  const s = run.snapshot;
  return {
    baseVersion: draft.baseVersion,
    liveVersion,
    nextVersion: (liveVersion ?? 0) + 1,
    updatedAt: draft.updatedAt,
    updatedBy: author?.name ?? null,
    settings: {
      name: s.name,
      purpose: s.purpose,
      provider: s.provider as ProviderId,
      model: s.model,
      systemPrompt: s.systemPrompt,
      temperature: s.temperature,
      maxTokens: s.maxTokens,
      dailyBudgetPence: s.dailyBudgetPence,
      voice: s.voice ?? null,
      voiceOverrides: s.voice ? s.voiceOverrides : {},
      replyStyle: s.replyStyle,
      maxToolCalls: s.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
      handoffOnFailure: s.handoffOnFailure ?? true,
    },
    changes: agentDraftChanges(live, s),
  };
}
