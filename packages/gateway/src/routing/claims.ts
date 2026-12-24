// Agents that take turns (D-355, FR-23 as amended). When several agents that take turns could
// answer a conversation, only one of them gets the turn: the agent that holds the conversation, if
// it can still answer and was given a turn here in the last 7 days; otherwise the first in turn
// (lowest priority number, then the oldest agent), which then holds it. Agents that do not take
// turns always get theirs, as before. Runs inside the publish transaction, which publishes of a
// workspace take one at a time (D-77), so two messages cannot hand one conversation to two agents.
//
// Not claimed: events without a conversation, and Playground conversations, where the person
// testing an agent must hear from that agent. A hand-off to people deletes the claim
// (../handoffs.ts), so the conversation starts again from the first in turn when it is given back.

import { type AgentId, schema, type Tx, type WorkspaceId } from '@weir/db';
import {
  AGENT_CONVERSATION_LIMITS,
  firstInTurn,
  PLAYGROUND_CONVERSATION_PREFIX,
} from '@weir/schemas';
import { and, eq } from 'drizzle-orm';

const { conversationClaims } = schema;

const DAY_MS = 24 * 60 * 60 * 1000;

/** An agent the event could start a turn for. */
export interface TurnCandidate {
  id: AgentId;
  takesTurns: boolean;
  turnPriority: number;
}

/**
 * The agents that get a turn, in the order given: every agent that does not take turns, and at
 * most one that does. Records which agent holds the conversation.
 */
export async function takeTurns<T extends TurnCandidate>(
  tx: Tx,
  input: {
    orgId: string;
    workspaceId: WorkspaceId;
    conversationId: string | null;
    /** The event time (the gateway's clock). */
    at: string;
    agents: readonly T[];
  },
): Promise<T[]> {
  const { workspaceId, conversationId, at, agents } = input;
  const sharing = agents.filter((agent) => agent.takesTurns);
  if (
    sharing.length === 0 ||
    !conversationId ||
    conversationId.startsWith(PLAYGROUND_CONVERSATION_PREFIX)
  ) {
    return [...agents];
  }
  const [claim] = await tx
    .select({ agentId: conversationClaims.agentId, lastTurnAt: conversationClaims.lastTurnAt })
    .from(conversationClaims)
    .where(
      and(
        eq(conversationClaims.workspaceId, workspaceId),
        eq(conversationClaims.conversationId, conversationId),
      ),
    )
    .for('update');
  const idleLimit = AGENT_CONVERSATION_LIMITS.claimIdleDays * DAY_MS;
  const fresh = claim !== undefined && Date.parse(at) - Date.parse(claim.lastTurnAt) <= idleLimit;
  const holder =
    (fresh ? sharing.find((agent) => agent.id === claim.agentId) : undefined) ??
    (firstInTurn(sharing) as T);
  await tx
    .insert(conversationClaims)
    .values({
      workspaceId,
      conversationId,
      orgId: input.orgId as typeof conversationClaims.$inferInsert.orgId,
      agentId: holder.id,
      lastTurnAt: at,
    })
    .onConflictDoUpdate({
      target: [conversationClaims.workspaceId, conversationClaims.conversationId],
      set: { agentId: holder.id, lastTurnAt: at },
    });
  return agents.filter((agent) => !agent.takesTurns || agent.id === holder.id);
}

/** D-355: a hand-off to people frees the conversation; it starts again from the first in turn. */
export async function releaseClaim(
  tx: Tx,
  workspaceId: WorkspaceId,
  conversationId: string,
): Promise<void> {
  await tx
    .delete(conversationClaims)
    .where(
      and(
        eq(conversationClaims.workspaceId, workspaceId),
        eq(conversationClaims.conversationId, conversationId),
      ),
    );
}
