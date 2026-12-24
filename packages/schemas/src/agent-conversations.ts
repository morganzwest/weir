// Which conversations an agent answers (D-355, FR-23 as amended): the HubSpot inboxes it answers,
// and whether it takes turns with the other agents that answer the same conversations, so only one
// of them answers each conversation. These are live routing settings, like an agent's status: they
// are not part of an agent version.

import { z } from 'zod';

/**
 * An inbox as routing knows it: `hubspot:<portalId>:<inboxId>`. The portal is part of the key
 * because inbox IDs are only unique inside one HubSpot account.
 */
export const INBOX_KEY_PATTERN = /^hubspot:\d{1,20}:\d{1,30}$/;

export const inboxKeySchema = z.string().regex(INBOX_KEY_PATTERN, 'Choose an inbox from the list');

/** The inbox key of a HubSpot inbox. */
export const hubspotInboxKey = (portalId: string, inboxId: string): string =>
  `hubspot:${portalId}:${inboxId}`;

export const AGENT_CONVERSATION_LIMITS = {
  inboxesMax: 50,
  priorityMin: 1,
  priorityMax: 999,
  priorityDefault: 100,
  /** A claim unused for this long is free again (D-355). */
  claimIdleDays: 7,
} as const;

export const AGENT_CONVERSATION_COPY = {
  saved: 'Conversations saved',
  tooManyInboxes: `Choose at most ${AGENT_CONVERSATION_LIMITS.inboxesMax} inboxes`,
  priority: `Enter a whole number from ${AGENT_CONVERSATION_LIMITS.priorityMin} to ${AGENT_CONVERSATION_LIMITS.priorityMax}`,
  inboxesUnavailable: 'HubSpot could not list its inboxes just now. Saved inboxes are kept.',
} as const;

/** "Conversations" on the agent's Access tab. */
export const setAgentConversationsSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(40),
  /** Empty: every inbox the workspace's HubSpot connections answer. */
  inboxKeys: z
    .array(inboxKeySchema)
    .max(AGENT_CONVERSATION_LIMITS.inboxesMax, AGENT_CONVERSATION_COPY.tooManyInboxes)
    .transform((keys) => [...new Set(keys)].sort()),
  takesTurns: z.boolean(),
  turnPriority: z
    .number(AGENT_CONVERSATION_COPY.priority)
    .int(AGENT_CONVERSATION_COPY.priority)
    .min(AGENT_CONVERSATION_LIMITS.priorityMin, AGENT_CONVERSATION_COPY.priority)
    .max(AGENT_CONVERSATION_LIMITS.priorityMax, AGENT_CONVERSATION_COPY.priority),
});
export type SetAgentConversationsInput = z.input<typeof setAgentConversationsSchema>;

/** An agent's conversation settings, as the console shows them. */
export interface AgentConversations {
  agentId: string;
  inboxKeys: string[];
  takesTurns: boolean;
  turnPriority: number;
  updatedAt: string;
  /**
   * The other active agents of the workspace that take turns, in the order a new conversation
   * goes to them (lowest priority number first).
   */
  takingTurns: { id: string; name: string; turnPriority: number; inboxKeys: string[] }[];
}

/** An inbox the agent can be limited to. */
export interface AgentInboxOption {
  key: string;
  name: string;
  /** The HubSpot connection's name in Weir. */
  connection: string;
}

/**
 * Whether an agent limited to `inboxKeys` answers an event from `eventInbox` (D-355). An agent
 * with no inboxes answers everything; an event with no inbox (web chat, the Playground) reaches
 * every agent, limited or not.
 */
export function answersInbox(
  inboxKeys: readonly string[],
  eventInbox: string | undefined,
): boolean {
  return inboxKeys.length === 0 || eventInbox === undefined || inboxKeys.includes(eventInbox);
}

/**
 * Who gets a conversation that no agent holds (D-355): the lowest priority number, then the
 * oldest agent ID (TypeIDs sort by creation time).
 */
export function firstInTurn<T extends { id: string; turnPriority: number }>(
  agents: readonly T[],
): T | undefined {
  return [...agents].sort(
    (a, b) => a.turnPriority - b.turnPriority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0];
}
