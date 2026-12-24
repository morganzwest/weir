// Settings > Integrations, Stripe (D-350): the card's copy, status words and the changes an edit
// form sends. Pure, so the component and the unit test agree. The restricted key and the webhook
// signing secret never come back from the server; the form only sends a key when a person pastes
// a new one. Kept apart from integrations.ts so the Stripe card can change on its own.

import {
  STRIPE_CONNECT_PERMISSION,
  STRIPE_EVENT_LABELS,
  STRIPE_WEIR_EVENTS,
  type StripeActionView,
  type StripeConnectionView,
  type StripeWeirEvent,
  type UpdateStripeConnectionInput,
} from '@weir/schemas';

export const STRIPE_CARD_COPY = {
  title: 'Stripe',
  description:
    'Payments, invoices, refunds and disputes in your Stripe account start flows and reach your agents as events. Turn on actions to let agents look up payments, create payment links and invoices, and issue refunds.',
  empty: {
    title: 'No Stripe account connected',
    description:
      'Connect a Stripe account with a restricted key. Then let Weir create the webhook endpoint, or add it in Stripe yourself.',
  },
  add: 'Connect Stripe',
  steps: [
    'In Stripe, open Developers > API keys and choose Create restricted key.',
    `For Weir to create the webhook, give it ${STRIPE_CONNECT_PERMISSION}. Add the permissions of any action you plan to turn on; each action lists what it needs.`,
    'Copy the key, which starts with rk_live_ or rk_test_, and paste it here.',
  ],
  keyHint: 'Stored encrypted and never shown again. Weir never asks for a secret key.',
  pauseDescription:
    'Weir turns off its webhook endpoint in Stripe, so events from this account stop arriving until you resume it. Stripe does not send the events it skipped later. Actions keep working.',
  pauseManualDescription:
    'Weir stops starting flows from this Stripe account. Stripe keeps sending to the endpoint you added; Weir answers and drops the events until you resume. Actions keep working.',
  actions: {
    title: 'Actions',
    description:
      'Turn on what agents and flows may do in this Stripe account. Each action is a contract: grant it to an agent or use it in a flow step. Weir never deletes anything in Stripe.',
    notGranted: 'Grant it to agents on their page, or add it to a flow as a connector step.',
  },
} as const;

type Badge = { status: string; label: string };

/** Status as StatusBadge reads it: a failed connection reads "Needs attention". */
export function stripeStatusBadge(status: StripeConnectionView['status']): Badge {
  if (status === 'failed') return { status: 'failed', label: 'Needs attention' };
  if (status === 'paused') return { status: 'paused', label: 'Paused' };
  return { status: 'active', label: 'Active' };
}

export const stripeModeLabel = (mode: StripeConnectionView['mode']): string =>
  mode === 'live' ? 'Live mode' : 'Test mode';

/** The events a connection publishes, as words, in the form's order. */
export function stripeEventLabels(events: readonly StripeWeirEvent[]): string[] {
  return STRIPE_WEIR_EVENTS.filter((event) => events.includes(event)).map(
    (event) => STRIPE_EVENT_LABELS[event],
  );
}

/** `events` with `event` added or removed, in the form's order. */
export function toggleStripeEvent(
  events: readonly StripeWeirEvent[],
  event: StripeWeirEvent,
  on: boolean,
): StripeWeirEvent[] {
  return STRIPE_WEIR_EVENTS.filter((e) => (e === event ? on : events.includes(e)));
}

export interface StripeEdit {
  name: string;
  events: readonly StripeWeirEvent[];
  /** Only when the person is replacing the key. */
  key?: string;
}

/** Only what changed, so an unchanged form saves nothing. */
export function stripeChanges(
  current: StripeConnectionView,
  next: StripeEdit,
): UpdateStripeConnectionInput {
  const changes: UpdateStripeConnectionInput = {};
  const name = next.name.trim();
  if (name !== current.name) changes.name = name;
  const sameEvents =
    next.events.length === current.events.length &&
    next.events.every((event) => current.events.includes(event));
  if (!sameEvents) changes.events = [...next.events];
  const key = next.key?.trim();
  if (key) changes.key = key;
  return changes;
}

/** What Disconnect does to a connection, for its confirmation. */
export function stripeDisconnectDescription(connection: StripeConnectionView): string {
  const parts = [
    connection.webhookSetup === 'manual'
      ? 'Events from this Stripe account stop arriving and the stored key is deleted. Delete the endpoint you added in Stripe yourself.'
      : 'Weir deletes its webhook endpoint in this Stripe account, so its events stop arriving, and the stored key is deleted.',
  ];
  if (connection.actions.some((action) => action.enabled)) {
    parts.push('Its actions stop working, and agents and flows that use them fail.');
  }
  parts.push(
    'Events from before stay in Weir. Payments, invoices and refunds in Stripe are not changed.',
  );
  return parts.join(' ');
}

/** The restricted key permissions an action needs, as a hint. */
export function stripeActionPermissions(action: StripeActionView): string {
  const list = action.permissions;
  if (list.length === 0) return '';
  const listed = list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
  return `Needs ${listed}`;
}
