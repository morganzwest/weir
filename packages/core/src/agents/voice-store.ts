// Reading shared voices (D-230) inside the caller's withTenant() transaction: the workspace's
// voices, voices by ID for the agents that use them, and the agents (not deleted) on each voice.
// Shared by the agent services (query, manage) and the voice services (voices.ts).

import {
  type AgentId,
  agents,
  agentVoices,
  type Tx,
  type VoiceId,
  type WorkspaceId,
} from '@weir/db';
import {
  type ReplyStyle,
  readReplyStyle,
  VOICE_LIMITS,
  type VoiceAgentRef,
  type VoiceOption,
} from '@weir/schemas';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

export interface StoredVoice {
  id: VoiceId;
  name: string;
  style: ReplyStyle;
  createdAt: string;
  updatedAt: string;
}

const voiceColumns = {
  id: agentVoices.id,
  name: agentVoices.name,
  style: agentVoices.style,
  createdAt: agentVoices.createdAt,
  updatedAt: agentVoices.updatedAt,
};

const toVoice = (
  row: Omit<StoredVoice, 'style'> & { style: Record<string, unknown> },
): StoredVoice => ({
  ...row,
  style: readReplyStyle(row.style),
});

/** The workspace's voices by name (at most `VOICE_LIMITS.listMax`). */
export async function workspaceVoices(tx: Tx, workspaceId: WorkspaceId): Promise<StoredVoice[]> {
  const rows = await tx
    .select(voiceColumns)
    .from(agentVoices)
    .where(eq(agentVoices.workspaceId, workspaceId))
    .orderBy(asc(sql`lower(${agentVoices.name})`), asc(agentVoices.id))
    .limit(VOICE_LIMITS.listMax);
  return rows.map(toVoice);
}

/** The Configuration tab's voice choices. */
export async function voiceOptions(tx: Tx, workspaceId: WorkspaceId): Promise<VoiceOption[]> {
  return (await workspaceVoices(tx, workspaceId)).map(({ id, name, style }) => ({
    id,
    name,
    style,
  }));
}

/** These voices of the workspace, keyed by ID; IDs of other workspaces are simply absent. */
export async function voicesById(
  tx: Tx,
  workspaceId: WorkspaceId,
  ids: readonly string[],
): Promise<Map<string, StoredVoice>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await tx
    .select(voiceColumns)
    .from(agentVoices)
    .where(
      and(eq(agentVoices.workspaceId, workspaceId), inArray(agentVoices.id, unique as VoiceId[])),
    );
  return new Map(rows.map((row) => [row.id, toVoice(row)]));
}

/** The voice, locked for the rest of the transaction, or null. */
export async function lockVoice(
  tx: Tx,
  workspaceId: WorkspaceId,
  voiceId: VoiceId,
): Promise<StoredVoice | null> {
  const [row] = await tx
    .select(voiceColumns)
    .from(agentVoices)
    .where(and(eq(agentVoices.id, voiceId), eq(agentVoices.workspaceId, workspaceId)))
    .for('update');
  return row ? toVoice(row) : null;
}

/** Agents (not deleted) on each of these voices, by name. */
export async function agentsOnVoices(
  tx: Tx,
  workspaceId: WorkspaceId,
  voiceIds: readonly VoiceId[],
): Promise<Map<string, (VoiceAgentRef & { id: AgentId })[]>> {
  const byVoice = new Map<string, (VoiceAgentRef & { id: AgentId })[]>();
  if (voiceIds.length === 0) return byVoice;
  const rows = await tx
    .select({ id: agents.id, name: agents.name, voiceId: agents.voiceId })
    .from(agents)
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        inArray(agents.voiceId, [...voiceIds]),
        isNull(agents.deletedAt),
      ),
    )
    .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id));
  for (const row of rows) {
    if (!row.voiceId) continue;
    const list = byVoice.get(row.voiceId) ?? [];
    list.push({ id: row.id, name: row.name });
    byVoice.set(row.voiceId, list);
  }
  return byVoice;
}
