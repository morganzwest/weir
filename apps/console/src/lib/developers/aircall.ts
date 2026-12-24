// Settings > Integrations, Aircall card copy and helpers (D-351). Plain functions so they are
// tested without a browser. British English, sentence case, no em dashes.

import { AIRCALL_EVENTS, type AircallConnectionView, type AircallEventName } from '@weir/schemas';

export const AIRCALL_EVENT_LABELS: Record<AircallEventName, string> = {
  'aircall.call.missed': 'Missed call',
  'aircall.call.ended': 'Call ended (answered or outbound)',
  'aircall.voicemail.left': 'Voicemail left',
  'aircall.call.tagged': 'Call tagged',
  'aircall.contact.created': 'Contact created',
};

export const AIRCALL_CARD_COPY = {
  title: 'Aircall',
  description:
    'Start flows from calls: missed calls, ended calls, voicemails, tags and new contacts. Turn on actions so agents and flows can note, tag and update in Aircall.',
  connect: 'Connect Aircall',
  empty: {
    title: 'No Aircall company connected',
    description:
      'Connect with an API ID and token from Aircall (Integrations & API > API keys). Then let Weir create the webhook, or add it in Aircall yourself.',
  },
  steps: [
    'In Aircall, open Integrations & API, then API keys.',
    'Generate an API key and copy the API ID and the API token.',
    'Paste both here. Weir checks them with Aircall.',
  ],
  tokenHint: 'Sealed by the vault. Weir never shows it again.',
  pauseDescription:
    'Weir stops starting flows from this Aircall company. Aircall keeps calling the webhook; Weir answers and drops the events until you resume.',
  removeDescription:
    'Weir deletes its webhook in Aircall, stops starting flows from this company and deprecates the contracts of its actions. Flows and agents that use them stop working.',
  actions: {
    title: 'Actions',
    description:
      'Each action you turn on becomes a contract that agents can be granted and flows can use as a step. Nothing here deletes in Aircall or sends texts.',
    notGranted:
      'Turned-on actions do nothing until you grant them to an agent or use them in a flow.',
    retry:
      'Weir looks before it writes so a retried call does not repeat a note, tag or contact. An insight card shown twice shows twice, so its calls are not retried.',
  },
} as const;

/** The events a connection hears, as words, in the order the form lists them. */
export function aircallEventLabels(events: readonly AircallEventName[]): string[] {
  return AIRCALL_EVENTS.filter((e) => events.includes(e)).map((e) => AIRCALL_EVENT_LABELS[e]);
}

/** Adds or removes one event, keeping the canonical order. */
export function toggleAircallEvent(
  events: readonly AircallEventName[],
  event: AircallEventName,
  on: boolean,
): AircallEventName[] {
  return AIRCALL_EVENTS.filter((e) => (e === event ? on : events.includes(e)));
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value) => b.includes(value));

/** Only what changed, so the ledger records only that. */
export function aircallChanges(
  current: AircallConnectionView,
  next: { name: string; triggers: AircallEventName[]; apiId?: string; apiToken?: string },
): { name?: string; triggers?: AircallEventName[]; apiId?: string; apiToken?: string } {
  const changes: {
    name?: string;
    triggers?: AircallEventName[];
    apiId?: string;
    apiToken?: string;
  } = {};
  if (next.name.trim() !== current.name) changes.name = next.name.trim();
  if (!sameSet(next.triggers, current.triggers)) changes.triggers = next.triggers;
  if (next.apiId !== undefined && next.apiToken !== undefined) {
    changes.apiId = next.apiId.trim();
    changes.apiToken = next.apiToken.trim();
  }
  return changes;
}

/** Status badge: paused, no webhook (events cannot arrive), or active. */
export function aircallStatusBadge(connection: AircallConnectionView): {
  status: 'active' | 'paused' | 'not_set_up';
  label: string;
} {
  if (connection.status === 'paused') return { status: 'paused', label: 'Paused' };
  if (!connection.webhook) return { status: 'not_set_up', label: 'No webhook' };
  return { status: 'active', label: 'Active' };
}
