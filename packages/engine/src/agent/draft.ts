// Running an agent as a saved version or as its draft (D-261, D-322). A snapshot's model settings,
// prompt, reply style and tool calls replace the live ones; the budget stays the live one (spend is
// the agent's, whatever it runs as) and so do its granted contracts and knowledge (a draft never
// changes those). Used by Shadow mode (a saved version or the frozen draft) and by a live turn
// for a Playground message that asked for the draft.
//
// A guest never gets a draft: a turn reads the draft only when the event is a Playground message
// (the Playground's channel source, a `play-` conversation) whose meta names this agent.

import { type AgentId, agentDrafts, agentVoices, type Tx, type VoiceId } from '@weir/db';
import {
  applyVoice,
  type LlmAgentSnapshot,
  PLAYGROUND_SOURCE_LABEL,
  readAgentSnapshot,
  readReplyStyle,
  type WeirEvent,
} from '@weir/schemas';
import { and, eq } from 'drizzle-orm';
import type { LlmTurnAgent, TurnAgent } from './turn-store';

/** The agent configured as `snapshot` says; `version` is what the turn or run records. */
export function agentFromSnapshot(
  agent: LlmTurnAgent,
  snapshot: LlmAgentSnapshot,
  version: number | null,
): LlmTurnAgent {
  return {
    ...agent,
    version,
    provider: snapshot.provider,
    model: snapshot.model,
    systemPrompt: snapshot.systemPrompt,
    temperature: snapshot.temperature,
    maxTokens: snapshot.maxTokens,
    dailyBudgetPence: agent.dailyBudgetPence,
    replyStyle: snapshot.replyStyle,
    maxToolCalls: snapshot.maxToolCalls ?? agent.maxToolCalls,
    handoffOnFailure: snapshot.handoffOnFailure ?? agent.handoffOnFailure,
  };
}

/** Prefix of the conversation IDs the Playground makes (D-124). */
const PLAYGROUND_CONVERSATION_PREFIX = 'play-';

/** Whether `event` is a Playground message that asked agent `agentId` to reply with its draft. */
export function wantsPlaygroundDraft(
  event: Pick<WeirEvent, 'source' | 'data' | 'meta'>,
  agentId: string,
): boolean {
  const conversationId = (event.data as Record<string, unknown>).conversationId;
  return (
    event.meta?.agentDraft === agentId &&
    event.source.kind === 'channel' &&
    event.source.label === PLAYGROUND_SOURCE_LABEL &&
    typeof conversationId === 'string' &&
    conversationId.startsWith(PLAYGROUND_CONVERSATION_PREFIX) &&
    event.meta?.conversationId === conversationId
  );
}

/**
 * D-322: the agent as its draft configures it, for a Playground message that asked for the draft;
 * otherwise (any other event, a Jev, no draft) the agent unchanged. Runs in the turn's
 * transaction. The turn records the live version the draft was started from.
 */
export async function withPlaygroundDraft(
  tx: Tx,
  agent: TurnAgent | null,
  event: Pick<WeirEvent, 'source' | 'data' | 'meta'>,
): Promise<TurnAgent | null> {
  if (agent?.kind !== 'llm' || agent.deleted) return agent;
  if (!wantsPlaygroundDraft(event, agent.id)) return agent;
  const [row] = await tx
    .select({
      snapshot: agentDrafts.snapshot,
      baseVersion: agentDrafts.baseVersion,
      workspaceId: agentDrafts.workspaceId,
    })
    .from(agentDrafts)
    .where(eq(agentDrafts.agentId, agent.id as AgentId));
  const snapshot = row ? readAgentSnapshot(row.snapshot) : null;
  if (!row || snapshot?.kind !== 'llm') return agent;
  // D-230: the draft's voice as it is now; a deleted voice leaves the style it gave.
  let replyStyle = snapshot.replyStyle;
  if (snapshot.voice) {
    const [voice] = await tx
      .select({ style: agentVoices.style })
      .from(agentVoices)
      .where(
        and(
          eq(agentVoices.id, snapshot.voice.id as VoiceId),
          eq(agentVoices.workspaceId, row.workspaceId),
        ),
      );
    if (voice) replyStyle = applyVoice(readReplyStyle(voice.style), snapshot.voiceOverrides);
  }
  return agentFromSnapshot(agent, { ...snapshot, replyStyle }, row.baseVersion ?? agent.version);
}
