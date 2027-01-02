// After a restore (ADR 0006 section 6): an agent turn that was queued or running in the backup does
// not run again. It is settled like any other turn, with an `agent.turn` ledger entry that says why.

import {
  type AgentId,
  agentTurns,
  type EventId,
  type RetentionWorkspace,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { AGENT_TURN_COPY, readTurnProgress } from '@weir/schemas';
import { and, asc, eq, ne } from 'drizzle-orm';
import { loadEvent } from '../store';
import type { Clock } from '../types';
import { agentActor, decisionSoFar, ledgerTurn } from './turn';
import {
  claimTurn,
  completeTurn,
  readAgent,
  readTurn,
  saveDecision,
  type TurnDecision,
  type TurnRow,
} from './turn-store';

const RESTORE_ACTOR = { kind: 'system', id: 'restore', label: 'Restore' } as const;

/** What the turn is settled with: what it already did stays on it, and its reply is not sent. */
function cancelledDecision(turn: TurnRow): TurnDecision {
  const restored = AGENT_TURN_COPY.reasons.restored;
  if (turn.action === null) {
    const progress = readTurnProgress(turn.toolProgress);
    return {
      ...(progress ? decisionSoFar(progress) : {}),
      action: 'skipped',
      reason: restored,
      reply: null,
    };
  }
  // Decided, but all it still had to do was send its reply.
  if (turn.action === 'answered' || turn.action === 'over_budget') {
    return { action: 'skipped', reason: restored, reply: null, jevMatch: null };
  }
  return { reason: turn.reason ?? restored, reply: null };
}

/**
 * Settles every unfinished turn of a workspace without a model call or a reply. The engine must be
 * stopped. Each turn has its own transaction, so a pass that was cut off can be repeated. Returns how
 * many turns were unfinished.
 */
export async function cancelUnfinishedTurns(
  { orgId, workspaceId }: RetentionWorkspace,
  clock: Clock,
): Promise<number> {
  const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: RESTORE_ACTOR };
  const unfinished = await withTenant(tenant, (tx) =>
    tx
      .select({ id: agentTurns.id })
      .from(agentTurns)
      .where(and(eq(agentTurns.workspaceId, workspaceId), ne(agentTurns.status, 'completed')))
      .orderBy(asc(agentTurns.createdAt), asc(agentTurns.id)),
  );
  for (const { id } of unfinished) {
    await withTenant(tenant, async (tx) => {
      const now = clock.now().toISOString();
      const turn = await claimTurn(tx, id, now);
      if (!turn) return;
      const event = await loadEvent(tx, turn.eventId as EventId);
      if (!event) throw new Error(`The event of agent turn ${id} is missing.`);
      const agent = (await readAgent(tx, turn.agentId as AgentId)) ?? {
        id: turn.agentId,
        name: 'Agent',
      };
      await saveDecision(tx, id, turn.attempts, cancelledDecision(turn));
      await completeTurn(tx, id, { replyMessageId: turn.replyMessageId }, now);
      const settled = await readTurn(tx, id);
      if (!settled) return;
      await ledgerTurn(
        tx,
        { ...tenant, actor: agentActor(agent) },
        {
          turn: settled,
          agent,
          agentModel:
            'kind' in agent && agent.kind === 'llm'
              ? { provider: agent.provider, model: agent.model }
              : null,
          event,
        },
      );
    });
  }
  return unfinished.length;
}
