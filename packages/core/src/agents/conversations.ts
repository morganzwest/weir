// Which conversations an agent answers (D-355, FR-23 as amended): the HubSpot inboxes it answers,
// whether it takes turns with other agents and its place in turn. Live routing settings like the
// agent's status, for either kind of agent (D-257): saving does not make a new agent version.
// Saving needs `agents:write` and writes one `agent.updated` in the same transaction.

import { type AgentId, agents, type Tx, type WorkspaceId, withTenant } from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  type AgentConversations,
  NotFound,
  type SetAgentConversationsInput,
  setAgentConversationsSchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import { assertUnchangedSince, lockAnyAgent } from './manage';

async function read(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentConversations | null> {
  const [row] = await tx
    .select({
      id: agents.id,
      inboxKeys: agents.inboxKeys,
      takesTurns: agents.takesTurns,
      turnPriority: agents.turnPriority,
      updatedAt: agents.updatedAt,
    })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  if (!row) return null;
  const others = await tx
    .select({
      id: agents.id,
      name: agents.name,
      turnPriority: agents.turnPriority,
      inboxKeys: agents.inboxKeys,
    })
    .from(agents)
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        ne(agents.id, agentId),
        eq(agents.takesTurns, true),
        eq(agents.status, 'active'),
        isNull(agents.deletedAt),
      ),
    )
    .orderBy(asc(agents.turnPriority), asc(agents.id));
  return {
    agentId: row.id,
    inboxKeys: [...row.inboxKeys].sort(),
    takesTurns: row.takesTurns,
    turnPriority: row.turnPriority,
    updatedAt: row.updatedAt,
    takingTurns: others,
  };
}

/** An agent's conversation settings and the other agents that take turns. Any member. */
export async function getAgentConversations(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentConversations> {
  assertAgentAccess(actor, workspaceId);
  assertAgentId(agentId);
  const settings = await withTenant(actor.tenant, (tx) => read(tx, workspaceId, agentId));
  if (!settings) throw new NotFound(AGENT_COPY.notFound);
  return settings;
}

/**
 * Saves the agent's inboxes, whether it takes turns and its place in turn. Nothing is written
 * when nothing changed. Conversations it holds stay with it while it can still answer them.
 */
export async function setAgentConversations(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: SetAgentConversationsInput,
): Promise<AgentConversations> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(setAgentConversationsSchema, input, 'The settings could not be saved.');
  const { tenant } = actor;
  return span('agent.conversations', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await lockAnyAgent(tx, workspaceId, agentId);
      assertUnchangedSince(agent, parsed.expectedUpdatedAt);
      const current = (await read(tx, workspaceId, agentId)) as AgentConversations;
      const before = {
        inboxKeys: current.inboxKeys,
        takesTurns: current.takesTurns,
        turnPriority: current.turnPriority,
      };
      const after = {
        inboxKeys: parsed.inboxKeys,
        takesTurns: parsed.takesTurns,
        turnPriority: parsed.turnPriority,
      };
      if (JSON.stringify(before) === JSON.stringify(after)) return current;
      await tx.update(agents).set(after).where(eq(agents.id, agentId));
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.updated',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agentId },
        summary: `${agent.name} conversations updated`,
        // Inbox keys are HubSpot account and inbox numbers: no guest data.
        payload: { conversations: { before, after } },
      });
      return (await read(tx, workspaceId, agentId)) as AgentConversations;
    }),
  );
}
