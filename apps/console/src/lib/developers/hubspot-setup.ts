// D-356: the guided HubSpot set-up in Settings > Integrations. Pure, so the dialog, the card and
// the unit test agree on the steps, what blocks each one and what the connection will read.
// "Every inbox" is never the result of leaving something blank: it is its own choice, confirmed
// by typing ALL_INBOXES_PHRASE.

import {
  type HubspotConnectionView,
  type HubspotInboxOption,
  type HubspotInboxScope,
  hubspotReadsInbox,
  INTEGRATION_COPY,
} from '@weir/schemas';

export const HUBSPOT_SETUP_STEPS = [
  { key: 'connect', title: 'Connect' },
  { key: 'inboxes', title: 'Inboxes' },
  { key: 'replies', title: 'Replies and hand-off' },
  { key: 'check', title: 'Check' },
  { key: 'review', title: 'Review' },
] as const;

export type HubspotSetupStep = (typeof HUBSPOT_SETUP_STEPS)[number]['key'];

/** What the person types to read every inbox. */
const ALL_INBOXES_PHRASE = 'every inbox';

export const HUBSPOT_SETUP_COPY = {
  title: 'Set up HubSpot',
  finishTitle: 'Finish setting up HubSpot',
  connect: {
    heading: 'Connect your HubSpot account',
    intro:
      'Weir needs to read conversations and tickets. Nothing is answered yet: you choose the inboxes in the next step.',
    oauthLabel: 'Connect with HubSpot',
    oauthHint: 'Sign in to HubSpot and approve access. Weir renews access by itself.',
    tokenLabel: 'Private app token',
    tokenHint: 'Paste the access token of a HubSpot private app. It starts with pat-.',
    oauthAway: 'You go to HubSpot to approve access, then come back here to finish set-up.',
    connected: 'Connected to HubSpot account',
  },
  inboxes: {
    heading: 'Which inboxes should Weir read?',
    intro:
      'Weir reads only the inboxes you tick. Messages in any other inbox are left alone. Start with one inbox: you can add more later.',
    allLabel: 'Read every inbox, including inboxes added in HubSpot later',
    allWarning:
      'Every inbox will reach Weir, including inboxes added later. Agents subscribed to guest messages could answer messages that were never meant for them.',
    confirmLabel: `Type ${ALL_INBOXES_PHRASE} to confirm`,
    none: 'This HubSpot account has no inboxes yet. Add one in HubSpot, then come back.',
  },
  replies: {
    heading: 'Replies and hand-off',
    intro: 'Choose who replies are sent as, and when Weir steps back for a person.',
  },
  check: {
    heading: 'Check an inbox before you connect',
    intro:
      'Pick any inbox, including one you did not tick, to see what happens to a new message there. Nothing is sent.',
    reads: (inbox: string) => `Weir reads new messages in ${inbox}`,
    readsBody:
      'Each new message becomes a guest.message.received event. Active agents subscribed to it answer, and their replies are sent back into the HubSpot thread.',
    quiet: (inbox: string) => `Weir stays quiet in ${inbox}`,
    quietBody: 'This inbox is not chosen, so Weir never reads its messages or replies in it.',
  },
  review: {
    heading: 'Check and connect',
    connect: 'Connect HubSpot',
    finish: 'Finish set-up',
  },
  summary: {
    title: 'What Weir will do',
    saved: 'Nothing is saved until you connect on the last step.',
    savedFinish: 'Nothing changes until you finish set-up on the last step.',
    reads: 'Reads',
    notRead: 'Not read',
  },
  blocked: {
    connect: 'Connect a HubSpot account to continue.',
    inboxes: INTEGRATION_COPY.hubspot.inboxesNeeded,
    confirmAll: `Type ${ALL_INBOXES_PHRASE} to confirm reading every inbox.`,
    replyAs: INTEGRATION_COPY.hubspot.replyAs,
    name: INTEGRATION_COPY.nameShort,
  },
  /** On the card, for a connection that reads no inbox (an install not finished). */
  unfinished: {
    badge: 'Set-up not finished',
    description: 'Weir reads no inbox of this account until you finish set-up.',
    action: 'Finish set-up',
  },
} as const;

export interface HubspotSetupState {
  connected: boolean;
  inboxIds: readonly string[];
  allInboxes: boolean;
  /** What the person typed to confirm every inbox. */
  allConfirm: string;
  /** Every inbox was already on before this set-up (no confirmation needed again). */
  allAlreadyOn?: boolean;
  name: string;
  replyAs: string;
}

/** True once the typed text confirms every inbox (case and outer spaces ignored). */
export const confirmsAllInboxes = (typed: string): boolean =>
  typed.trim().toLowerCase() === ALL_INBOXES_PHRASE;

/** The inbox scope the set-up would save. */
export function setupScope(state: Pick<HubspotSetupState, 'allInboxes' | 'inboxIds'>) {
  return (state.allInboxes ? 'all' : state.inboxIds) satisfies HubspotInboxScope;
}

/** Why a step cannot be left forward yet, or null when it can. */
export function hubspotSetupBlocker(step: HubspotSetupStep, state: HubspotSetupState) {
  const B = HUBSPOT_SETUP_COPY.blocked;
  switch (step) {
    case 'connect':
      return state.connected ? null : B.connect;
    case 'inboxes':
      if (state.allInboxes) {
        return state.allAlreadyOn || confirmsAllInboxes(state.allConfirm) ? null : B.confirmAll;
      }
      return state.inboxIds.length > 0 ? null : B.inboxes;
    case 'replies':
      if (state.name.trim().length < 3) return B.name;
      return state.replyAs ? null : B.replyAs;
    default:
      return null;
  }
}

/** The furthest step that can be reached: the first one that is blocked, else the last. */
export function hubspotSetupReach(state: HubspotSetupState): number {
  const blocked = HUBSPOT_SETUP_STEPS.findIndex((s) => hubspotSetupBlocker(s.key, state) !== null);
  return blocked < 0 ? HUBSPOT_SETUP_STEPS.length - 1 : blocked;
}

export interface InboxCoverage {
  id: string;
  name: string;
  reads: boolean;
}

/** Every inbox of the account, and whether the connection reads it. */
export function inboxCoverage(
  inboxes: readonly HubspotInboxOption[],
  scope: HubspotInboxScope,
): InboxCoverage[] {
  return inboxes.map((inbox) => ({
    id: inbox.id,
    name: inbox.name,
    reads: hubspotReadsInbox(scope, inbox.id),
  }));
}

/** One sentence for the summary panel and the review step. */
export function setupSentence(inboxes: readonly HubspotInboxOption[], scope: HubspotInboxScope) {
  if (scope === 'all') {
    return 'Weir reads every inbox of this account, including inboxes added later.';
  }
  const read = inboxes.filter((inbox) => scope.includes(inbox.id));
  if (read.length === 0) return 'Weir reads no inbox yet.';
  const names = read.map((inbox) => inbox.name);
  const listed =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  const others = inboxes.length - read.length;
  const rest =
    others === 0
      ? ''
      : others === 1
        ? ' The other inbox is left alone.'
        : ` The other ${others} inboxes are left alone.`;
  return `Weir reads ${listed}.${rest}`;
}

/** "Reads 2 of 7 inboxes" for the summary panel. */
export function readsHeadline(inboxes: readonly HubspotInboxOption[], scope: HubspotInboxScope) {
  if (scope === 'all') return 'Reads every inbox';
  const read = inboxes.filter((inbox) => scope.includes(inbox.id)).length;
  return `Reads ${read} of ${inboxes.length} ${inboxes.length === 1 ? 'inbox' : 'inboxes'}`;
}

/** A connection that reads no inbox: an install whose set-up is not finished. */
export const setupUnfinished = (connection: HubspotConnectionView): boolean =>
  !connection.allInboxes && connection.inboxIds.length === 0;
