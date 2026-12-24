// Settings > Integrations, the webhook panel of a Stripe or Aircall connection (D-353): whether
// Weir created the webhook through the provider's API, the admin added it in the provider's
// dashboard, or there is none yet; the address to send events to; and the steps to add it by hand.
// Pure copy and helpers so the component and its unit test agree. British English, no em dashes.

import {
  AIRCALL_WEBHOOK_EVENTS,
  type AircallWebhookSetup,
  aircallWebhookPath,
  type StripeWebhookSetup,
  type StripeWeirEvent,
  stripeEventTypesFor,
  stripeWebhookPath,
} from '@weir/schemas';

export type WebhookProvider = 'Stripe' | 'Aircall';
export type WebhookSetup = StripeWebhookSetup | AircallWebhookSetup;

/** The address a provider sends a connection's events to. */
export function webhookAddress(
  provider: WebhookProvider,
  hooksBaseUrl: string,
  connectionId: string,
): string {
  const path =
    provider === 'Stripe' ? stripeWebhookPath(connectionId) : aircallWebhookPath(connectionId);
  return `${hooksBaseUrl.replace(/\/+$/, '')}${path}`;
}

/** Whether a provider can reach the address: only public https addresses work. */
export function isPublicHttps(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const local =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    !host.includes('.');
  return url.protocol === 'https:' && !local;
}

/** The provider's own event names to tick when adding the webhook by hand. */
export function providerEventTypes(
  provider: WebhookProvider,
  events: readonly StripeWeirEvent[],
): string[] {
  return provider === 'Stripe' ? stripeEventTypesFor(events) : [...AIRCALL_WEBHOOK_EVENTS];
}

export function webhookStatusLine(provider: WebhookProvider, setup: WebhookSetup): string {
  switch (setup) {
    case 'weir':
      return `Weir created this webhook in ${provider} and keeps it up to date.`;
    case 'manual':
      return `You added this webhook in ${provider}. Change its events or remove it there.`;
    default:
      return `No webhook yet, so no events arrive. Add it in ${provider}, or let Weir create it.`;
  }
}

export const WEBHOOK_SETUP_COPY = {
  title: 'Webhook',
  addressLabel: 'Send events to',
  copy: 'Copy',
  copied: 'Address copied',
  notPublic:
    'This address is not public https, so the provider cannot reach it. Set WEIR_DOMAIN for the console.',
  useOwn: 'Add it myself instead',
  letWeir: 'Let Weir create it',
  letWeirAgain: 'Let Weir create it again',
  save: 'Save',
  hide: 'Hide steps',
  stepsTitle: (provider: WebhookProvider) => `Add the webhook in ${provider}`,
  eventsTitle: 'Events to choose',
  replacesWeir: (provider: WebhookProvider) =>
    `Saving replaces the webhook Weir created: Weir deletes it in ${provider}, so events are never sent twice.`,
  stripe: {
    steps: [
      'In Stripe, open Developers > Webhooks and choose Add destination (or Add endpoint).',
      'Choose the account’s events, then tick the events listed below.',
      'Choose Webhook endpoint and paste the address above as the endpoint URL. Create the destination.',
      'Open it, reveal the signing secret, which starts with whsec_, and paste it here.',
    ],
    secretLabel: 'Signing secret',
    secretPlaceholder: 'whsec_…',
    secretHint: 'Stored encrypted and never shown again. Weir checks every event against it.',
    saved: 'Webhook saved',
    savedDescription: 'Events from Stripe start flows from now on. Recorded on the ledger.',
    created: 'Weir created its webhook in Stripe',
  },
  aircall: {
    steps: [
      'In Aircall, open Integrations & API, find Webhook and choose Install (or Add a new webhook).',
      'Give it a name, paste the address above as the URL and tick the events listed below.',
      'Save it, then copy the token Aircall shows for the webhook and paste it here.',
    ],
    secretLabel: 'Webhook token',
    secretPlaceholder: 'Token from Aircall',
    secretHint: 'Stored encrypted and never shown again. Weir checks every call against it.',
    saved: 'Webhook saved',
    savedDescription: 'Calls start flows from now on. Recorded on the ledger.',
    created: 'Weir created its webhook in Aircall',
  },
} as const;
