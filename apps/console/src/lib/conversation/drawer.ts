// The conversation drawer (D-317): any agent conversation, opened over the current page with
// `?conversation=<id>` so it can be linked and shared, and shown as the Playground shows it,
// with what each reply read. Pure helpers and copy: British English, sentence case, no em dashes.

import type { PlaygroundConversation } from '@weir/core';

/** The query parameter that opens the drawer. */
export const CONVERSATION_PARAM = 'conversation';

export const CONVERSATION_COPY = {
  title: (guest: string | null) => (guest ? `Conversation with ${guest}` : 'Conversation'),
  loading: 'Loading conversation',
  failed: 'Could not load this conversation',
  failedHint: 'Check your connection and try again.',
  empty: 'No messages in this conversation yet.',
  open: 'Open conversation',
  tabs: { chat: 'Chat and reasoning', trace: 'Behind the scenes' },
  handedOff: 'Handed off to the team',
  replies: (n: number) => `${n} ${n === 1 ? 'reply' : 'replies'} by an agent`,
  total: (cost: string) => `Total ${cost}`,
  read: (n: number) => `Read from knowledge (${n} ${n === 1 ? 'passage' : 'passages'})`,
  showRead: (n: number) => `Show what it read (${n})`,
  hideRead: 'Hide what it read',
  live: 'Live records looked up',
  textNow: 'This reply was made before passages were kept, so this is the passage as it reads now.',
  textGone: 'This passage has since been removed, and replies before 9 December 2026 kept no copy.',
  masked: (n: number) =>
    `${n} personal ${n === 1 ? 'detail was' : 'details were'} masked before the model saw them.`,
  openHandoffs: 'Open hand-offs',
  liveHint: 'Live: new messages appear here',
} as const;

/**
 * The current page's address with the drawer opened on `conversationId`, or closed when null.
 * Keeps every other query parameter and the order they were in.
 */
export function conversationHref(
  pathname: string,
  search: string,
  conversationId: string | null,
): string {
  const params = new URLSearchParams(search);
  if (conversationId) params.set(CONVERSATION_PARAM, conversationId);
  else params.delete(CONVERSATION_PARAM);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export interface ConversationSummary {
  guestName: string | null;
  startedAt: string | null;
  replies: number;
  costMicroPence: number;
  handedOff: boolean;
}

/** The drawer's header: who, when it started, how many agent replies, their cost, hand-off. */
export function conversationSummary(
  conversation: Pick<PlaygroundConversation, 'items' | 'turns'>,
): ConversationSummary {
  const users = conversation.items.filter((i) => i.kind === 'user');
  const guestName = users.find((i) => i.guestName)?.guestName ?? null;
  return {
    guestName,
    startedAt: conversation.items[0]?.ts ?? null,
    replies: conversation.turns.length,
    costMicroPence: conversation.turns.reduce((n, t) => n + t.costMicroPence, 0),
    handedOff: conversation.turns.some((t) => t.handedOff),
  };
}
