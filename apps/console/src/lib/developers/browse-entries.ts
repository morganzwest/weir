// What each kind of connected thing says to the browse toolbar (D-341): its health, the words
// search looks at, and when it last did something. Plain functions, so the server can seed the
// first paint and the cards can re-register after a change.

import {
  type AircallConnectionView,
  HUBSPOT_AUTH_KIND_LABELS,
  type HubspotConnectionView,
  MCP_AUTH_LABELS,
  type McpConnectionView,
  type StripeConnectionView,
  type TeamsTargetView,
} from '@weir/schemas';
import type { BrowseEntry, Health } from '../browse';
import { noticeLabels } from './integrations';

const latest = (...values: (string | null | undefined)[]): string | null =>
  values.reduce<string | null>(
    (best, value) => (value && (best === null || value > best) ? value : best),
    null,
  );

/** An MCP server: failed or waiting for a sign-in needs attention (D-301). */
export function mcpConnectionEntry(connection: McpConnectionView): BrowseEntry {
  const signInNeeded =
    connection.authKind === 'oauth_authorization_code' && connection.signedInAt === null;
  const health: Health =
    connection.status === 'failed' || signInNeeded
      ? 'attention'
      : connection.status === 'untested'
        ? 'untested'
        : 'active';
  return {
    id: connection.id,
    kind: 'mcp',
    name: connection.name,
    health,
    text: [
      connection.url,
      `${connection.prefix}.*`,
      MCP_AUTH_LABELS[connection.authKind],
      connection.serverName ?? '',
      ...connection.tools.flatMap((tool) => [tool.name, tool.title, tool.contractName]),
    ],
    activeAt: connection.lastTestedAt,
  };
}

export function hubspotEntry(connection: HubspotConnectionView): BrowseEntry {
  return {
    id: connection.id,
    kind: 'hubspot',
    name: connection.name,
    health:
      connection.status === 'failed'
        ? 'attention'
        : connection.status === 'paused'
          ? 'paused'
          : 'active',
    text: [
      'HubSpot',
      connection.portalId,
      connection.replyAsName,
      HUBSPOT_AUTH_KIND_LABELS[connection.authKind],
    ],
    activeAt: latest(connection.lastWebhookAt, connection.lastPolledAt),
  };
}

/** A Teams channel: the last delivery failing needs attention, even while it stays active. */
export function teamsEntry(target: TeamsTargetView): BrowseEntry {
  return {
    id: target.id,
    kind: 'teams',
    name: target.name,
    health: target.status === 'paused' ? 'paused' : target.lastError ? 'attention' : 'active',
    text: ['Microsoft Teams', target.urlHost, ...noticeLabels(target.kinds)],
    activeAt: target.lastDeliveredAt,
  };
}

/** A Stripe account (D-350): failed, or a last error while active, needs attention. */
export function stripeEntry(connection: StripeConnectionView): BrowseEntry {
  return {
    id: connection.id,
    kind: 'stripe',
    name: connection.name,
    health:
      connection.status === 'failed' || connection.lastError
        ? 'attention'
        : connection.status === 'paused'
          ? 'paused'
          : 'active',
    text: ['Stripe', connection.mode, connection.accountId ?? '', connection.keyHint],
    activeAt: connection.lastEventAt,
  };
}

/** An Aircall company (D-351): failed, no webhook, or a last error needs attention. */
export function aircallEntry(connection: AircallConnectionView): BrowseEntry {
  return {
    id: connection.id,
    kind: 'aircall',
    name: connection.name,
    health:
      connection.status === 'failed' || !connection.webhook || connection.lastError
        ? 'attention'
        : connection.status === 'paused'
          ? 'paused'
          : 'active',
    text: ['Aircall', connection.companyName ?? ''],
    activeAt: connection.lastWebhookAt,
  };
}
