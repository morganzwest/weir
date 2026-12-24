// Settings > Integrations (D-218 HubSpot, D-219 Microsoft Teams): the tab's copy, status words
// and the changes an edit form sends. Pure, so the components and the unit test agree. The
// HubSpot token, the HubSpot app's client secret (D-238) and the Teams webhook URL never come back
// from the server; the forms only send them when a person pastes a new one. D-242: "Connect with
// HubSpot" and what its callback says; D-243: the CRM actions of a connection.

import {
  HUBSPOT_CHANNEL_KIND_LABELS,
  HUBSPOT_INSTALL_FAILURE_COPY,
  HUBSPOT_INSTALL_FAILURES,
  HUBSPOT_POLL_INTERVAL_SECONDS,
  HUBSPOT_WEBHOOK_POLL_INTERVAL_SECONDS,
  type HubspotActionView,
  type HubspotConnectionView,
  type HubspotInstallFailure,
  hubspotInboxScope,
  hubspotSendChannels,
  hubspotWebhookPath,
  TEAMS_NOTICE_KINDS,
  TEAMS_NOTICE_LABELS,
  type TeamsNoticeKind,
  type TeamsTargetView,
  type UpdateHubspotConnectionInput,
  type UpdateTeamsTargetInput,
} from '@weir/schemas';

export const INTEGRATIONS_COPY = {
  intro:
    'Bring guest conversations in from HubSpot and send approval notices to Microsoft Teams. Every change is recorded on the ledger.',
  readOnly: {
    title: 'Only owners and admins can manage integrations',
    description:
      'Ask an owner or admin of your organisation to connect HubSpot or Microsoft Teams for you.',
  },
  storedHint: 'Stored encrypted and never shown again.',
  hubspot: {
    title: 'HubSpot',
    description:
      'New messages in your HubSpot inboxes reach your agents as guest messages, and their replies are sent back into the same thread. Flow message steps send WhatsApp, SMS and email through HubSpot.',
    empty: {
      title: 'No HubSpot account connected',
      description:
        'Connect one with a private app access token to answer live chat, email and form messages.',
    },
    connect: 'Connect HubSpot',
    scopesIntro: 'Create a private app in HubSpot with these scopes, then paste its access token.',
    /** D-243: CRM actions need write scopes the channel does not. */
    actionScopesHint:
      'To use CRM actions, also add crm.objects.contacts.write for contacts, crm.objects.tickets.write for tickets (with crm.schemas.tickets.read and crm.schemas.tickets.write to create them), and crm.objects.companies.write or crm.objects.deals.write to link companies or deals.',
    fromNow:
      'Weir reads only messages and tickets that arrive from now on. Nothing older is answered.',
    noUsers: 'This HubSpot account has no users to reply as.',
    noInboxes: 'This HubSpot account has no inboxes yet. Add one in HubSpot, then come back.',
    /** D-356: choosing none never means every inbox. */
    inboxesHint: 'Weir reads only the inboxes you tick. Messages in other inboxes are left alone.',
    ticketsLabel: 'Raise an event for new tickets',
    ticketsHint: 'Each new ticket publishes hubspot.ticket.created for your flows and agents.',
    handoffLabel: 'Stop when a person replies',
    handoffHint: 'Once someone on your team replies in a thread, the agent stops answering it.',
    optionsFailed:
      'Weir could not read the users and inboxes of this account. Replace the token to change them.',
    pauseDescription:
      'Weir stops reading this account and stops replying until you resume it. Messages that arrive while it is paused are not answered, even after you resume.',
    /** D-237: what flow message steps can send through the connection. */
    noSendChannels: 'No WhatsApp, SMS or email accounts in the inboxes it reads',
    /** D-238: instant delivery through HubSpot webhooks. */
    webhooks: {
      label: 'Instant delivery',
      hint: `HubSpot tells Weir about new messages and tickets as they arrive. Weir still checks every ${HUBSPOT_WEBHOOK_POLL_INTERVAL_SECONDS / 60} minutes in case a call is missed.`,
      on: 'Instant delivery on',
      off: `Checks for new messages every ${HUBSPOT_POLL_INTERVAL_SECONDS} seconds`,
      noCallYet: 'No call from HubSpot yet',
      urlLabel: 'Webhook URL',
      stepsTitle: 'Set it up in HubSpot',
      steps: [
        'In HubSpot, open the private app whose access token Weir uses and go to its Webhooks tab.',
        'Paste the webhook URL below as the target URL.',
        'Create a subscription for new conversation messages, and one for ticket creation if new tickets raise an event.',
        'Copy the client secret from the Auth tab of the same app, paste it here and save.',
      ],
      secretLabel: 'Client secret',
      secretHint:
        'HubSpot signs every call with it. Weir refuses calls that are unsigned, older than 5 minutes or signed with another secret. Stored encrypted and never shown again.',
      secretStoredHint:
        'A client secret is stored. Paste a new one only to replace it; it is stored encrypted and never shown again.',
      offNote: 'Turning instant delivery off deletes the stored client secret.',
      /** D-242: a connection made with HubSpot has no private app of its own. */
      oauthFirstStep:
        'In HubSpot, open or create a private app in this account and go to its Webhooks tab. Weir keeps using your HubSpot sign-in to read and reply.',
    },
    /** D-242: one-click install through HubSpot's own sign-in. */
    oauth: {
      connect: 'Connect with HubSpot',
      useToken: 'Use a private app token',
      emptyDescription:
        'Connect your HubSpot account to answer live chat, email and form messages, or use a private app access token.',
      reconnect: 'Connect with HubSpot again',
      connected: 'HubSpot connected',
      /** D-356: an install reads no inbox until its set-up is finished. */
      connectedDescription:
        'Finish set-up to choose which inboxes Weir reads and who replies. Until then Weir reads no inbox.',
      reconnected: 'HubSpot connected again',
      reconnectedDescription:
        'Weir now uses your HubSpot sign-in for this account. Everything else stays as it was.',
      failed: 'HubSpot not connected',
      replaceLabel: 'Use a private app token instead',
      replaceHint:
        'A token of a private app in the same HubSpot account. Stored encrypted and never shown again. When you save, Weir stops using the HubSpot sign-in and asks HubSpot to forget it.',
    },
    /** D-313: Weir's HubSpot app, for connections made with Connect with HubSpot. */
    app: {
      instant: 'Instant delivery through the Weir app',
      instantHint:
        'Weir’s HubSpot app tells Weir about new messages and tickets as they arrive. There is nothing to set up in HubSpot.',
      noCallYet: 'No call from the Weir app yet',
      workflowLabel: 'Allow HubSpot workflows to create Weir events',
      workflowHint:
        'In HubSpot, add the Create Weir event action to a workflow. Each enrolled record raises the event type you choose, checked by the gateway like any other event.',
      workflowOn: 'Create Weir event on',
      workflowOff: 'HubSpot workflows cannot create Weir events',
      workflowUnused: 'In HubSpot, add the Create Weir event action to a workflow',
      privateWebhooksLabel: 'Also use a private app’s webhooks',
      privateWebhooksHint:
        'Weir’s HubSpot app already delivers new messages and tickets as they arrive. Turn this on only if whoever runs Weir asked you to.',
    },
    /** D-243: built-in CRM actions, each a connector contract. */
    actions: {
      title: 'CRM actions',
      description:
        'Turn on what agents and flows may do in this HubSpot account. Each action is a contract: grant it to an agent or use it in a flow step. Weir never deletes anything in HubSpot.',
      notGranted: 'Grant it to agents on their page, or add it to a flow as a connector step.',
    },
  },
  teams: {
    title: 'Microsoft Teams',
    description:
      'Post a card to a Teams channel when an approval needs a person, and for the other notices you choose. Approvals are still decided in the Weir inbox; each card links to it.',
    empty: {
      title: 'No Teams channels yet',
      description: 'Add a channel to tell your approvers in Teams when something needs them.',
    },
    add: 'Add channel',
    warning:
      'Anyone who can read the Teams channel sees the titles of approvals. Choose a channel only your approvers can read.',
    steps: [
      'In Teams, open the channel and choose Workflows.',
      'Use the template “Post to a channel when a webhook request is received”.',
      'Copy the URL the workflow gives you and paste it here.',
    ],
    urlHint: 'Stored encrypted and never shown again. Weir shows only its host.',
    pauseDescription:
      'Weir stops posting to this channel until you resume it. Notices raised while it is paused are not posted later.',
    removeDescription:
      'Weir stops posting to this channel, cards waiting to be posted are dropped and the stored webhook URL is deleted. The workflow in Teams is not changed; turn it off there if you no longer need it.',
    testSent: 'Test card sent',
    testSentDescription: 'Check the channel in Teams.',
  },
} as const;

type Badge = { status: string; label: string };

/** Status as StatusBadge reads it: a failed connection reads "Needs attention". */
export function hubspotStatusBadge(status: HubspotConnectionView['status']): Badge {
  if (status === 'failed') return { status: 'failed', label: 'Needs attention' };
  if (status === 'paused') return { status: 'paused', label: 'Paused' };
  return { status: 'active', label: 'Active' };
}

export function teamsStatusBadge(status: TeamsTargetView['status']): Badge {
  return status === 'paused'
    ? { status: 'paused', label: 'Paused' }
    : { status: 'active', label: 'Active' };
}

/** D-356: "Every inbox" only when chosen; "No inbox yet" until set-up is finished. */
export function inboxSummary(
  connection: Pick<HubspotConnectionView, 'allInboxes' | 'inboxIds'>,
): string {
  if (connection.allInboxes) return 'Every inbox';
  const count = connection.inboxIds.length;
  if (count === 0) return 'No inbox yet';
  return count === 1 ? '1 inbox' : `${count} inboxes`;
}

/** The notices a channel hears, as words, in the order the form lists them. */
export function noticeLabels(kinds: readonly TeamsNoticeKind[]): string[] {
  return TEAMS_NOTICE_KINDS.filter((kind) => kinds.includes(kind)).map(
    (kind) => TEAMS_NOTICE_LABELS[kind],
  );
}

/** `kinds` with `kind` added or removed, in the form's order. */
export function toggleKind(
  kinds: readonly TeamsNoticeKind[],
  kind: TeamsNoticeKind,
  on: boolean,
): TeamsNoticeKind[] {
  return TEAMS_NOTICE_KINDS.filter((k) => (k === kind ? on : kinds.includes(k)));
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value) => b.includes(value));

/** What message steps can send through a connection (D-237), as words. */
export function sendChannelSummary(connection: HubspotConnectionView): string {
  // Mid-sentence, email is a common noun; WhatsApp and SMS keep their capitals.
  const channels = hubspotSendChannels(
    connection.channelAccounts,
    hubspotInboxScope(connection),
  ).map((channel) => (channel === 'email' ? 'email' : HUBSPOT_CHANNEL_KIND_LABELS[channel]));
  if (channels.length === 0) return INTEGRATIONS_COPY.hubspot.noSendChannels;
  const listed =
    channels.length === 1
      ? channels[0]
      : `${channels.slice(0, -1).join(', ')} and ${channels.at(-1)}`;
  return `Sends ${listed}`;
}

/** What Disconnect does to a connection (D-242, D-243), for its confirmation. */
export function hubspotDisconnectDescription(connection: HubspotConnectionView): string {
  const parts = [
    'Weir stops reading this HubSpot account and stops replying in its conversations, and the stored token is deleted.',
  ];
  if (connection.actions.some((action) => action.enabled)) {
    parts.push('Its CRM actions stop working, and agents and flows that use them fail.');
  }
  if (connection.authKind === 'oauth') {
    parts.push('HubSpot is asked to forget Weir’s access.');
  }
  parts.push('Events and replies from before stay in Weir, and nothing else changes in HubSpot.');
  return parts.join(' ');
}

/** The scopes a CRM action needs, as a hint (D-243). */
export function hubspotActionScopes(action: HubspotActionView): string {
  const scopes = action.scopes;
  if (scopes.length === 0) return '';
  const listed =
    scopes.length === 1 ? scopes[0] : `${scopes.slice(0, -1).join(', ')} and ${scopes.at(-1)}`;
  return `Needs ${listed}`;
}

/** Why a CRM action cannot be turned on: HubSpot did not grant its scopes (OAuth only). */
export function hubspotActionBlocked(action: HubspotActionView): string | null {
  if (action.enabled || action.missingScopes.length === 0) return null;
  return `HubSpot did not allow ${action.missingScopes.join(', ')}. Connect with HubSpot again and allow it.`;
}

export type HubspotInstallNotice =
  | { kind: 'connected' | 'reconnected'; connectionId: string | null }
  | { kind: 'failed'; message: string };

/** What the page says after "Connect with HubSpot" comes back (D-242), from its query string. */
export function hubspotInstallNotice(query: {
  hubspot?: string | string[] | undefined;
  reason?: string | string[] | undefined;
  connection?: string | string[] | undefined;
}): HubspotInstallNotice | null {
  const one = (value: string | string[] | undefined) => (typeof value === 'string' ? value : null);
  const outcome = one(query.hubspot);
  const connection = one(query.connection);
  const connectionId = connection && /^hsc_[0-9a-z]{26}$/.test(connection) ? connection : null;
  if (outcome === 'connected' || outcome === 'reconnected') return { kind: outcome, connectionId };
  if (outcome !== 'failed') return null;
  const reason = one(query.reason);
  const known = HUBSPOT_INSTALL_FAILURES.find((r) => r === reason) as
    | HubspotInstallFailure
    | undefined;
  return { kind: 'failed', message: HUBSPOT_INSTALL_FAILURE_COPY[known ?? 'failed'] };
}

/** The address HubSpot calls for a connection (D-238), on the hooks host. */
export function hubspotWebhookUrl(hooksBaseUrl: string, connectionId: string): string {
  return `${hooksBaseUrl.replace(/\/+$/, '')}${hubspotWebhookPath(connectionId)}`;
}

export interface HubspotEdit {
  name: string;
  /** Undefined when the users could not be read (the field was not shown). */
  replyAs?: string;
  /** Undefined when the inboxes could not be read. */
  inboxIds?: readonly string[];
  /** D-356: read every inbox; undefined when the inboxes could not be read. */
  allInboxes?: boolean;
  tickets: boolean;
  handoff: boolean;
  /** A newly pasted token, or undefined to keep the stored one. */
  token?: string;
  /** D-238: instant delivery; undefined leaves it as it is. */
  webhooks?: boolean;
  /** D-238: a newly pasted client secret, or undefined (or empty) to keep the stored one. */
  appSecret?: string;
  /** D-313: HubSpot workflows may create Weir events; undefined leaves it as it is. */
  workflowActions?: boolean;
}

/**
 * Only what the edit form changed: reply-as and inboxes make Weir read HubSpot again, so they are
 * sent only when they differ.
 */
export function hubspotChanges(
  current: HubspotConnectionView,
  next: HubspotEdit,
): UpdateHubspotConnectionInput {
  const name = next.name.trim();
  return {
    ...(name !== current.name ? { name } : {}),
    ...(next.token !== undefined ? { token: next.token.trim() } : {}),
    ...(next.replyAs !== undefined && next.replyAs !== current.replyAs
      ? { replyAs: next.replyAs }
      : {}),
    // D-356: every inbox is sent as its own choice; turning it off sends the inboxes chosen.
    ...(next.allInboxes !== undefined && next.allInboxes !== current.allInboxes
      ? { allInboxes: next.allInboxes }
      : {}),
    ...(next.inboxIds !== undefined &&
    !(next.allInboxes ?? current.allInboxes) &&
    (current.allInboxes || !sameSet(next.inboxIds, current.inboxIds))
      ? { inboxIds: [...next.inboxIds] }
      : {}),
    ...(next.tickets !== current.tickets ? { tickets: next.tickets } : {}),
    ...(next.handoff !== current.handoff ? { handoff: next.handoff } : {}),
    ...(next.webhooks !== undefined && next.webhooks !== current.webhooks
      ? { webhooks: next.webhooks }
      : {}),
    // A secret only matters while instant delivery stays on.
    ...(next.appSecret?.trim() && (next.webhooks ?? current.webhooks)
      ? { appSecret: next.appSecret.trim() }
      : {}),
    ...(next.workflowActions !== undefined && next.workflowActions !== current.workflowActions
      ? { workflowActions: next.workflowActions }
      : {}),
  };
}

export interface TeamsEdit {
  name: string;
  /** A newly pasted webhook URL, or undefined to keep the stored one. */
  url?: string;
  kinds: readonly TeamsNoticeKind[];
}

export function teamsChanges(current: TeamsTargetView, next: TeamsEdit): UpdateTeamsTargetInput {
  const name = next.name.trim();
  return {
    ...(name !== current.name ? { name } : {}),
    ...(next.url !== undefined ? { url: next.url.trim() } : {}),
    ...(!sameSet(next.kinds, current.kinds) ? { kinds: [...next.kinds] } : {}),
  };
}

/**
 * Field messages of a failed action for the fields the form shows; anything else (no field, or a
 * field the form does not have) goes to the form's alert.
 */
export function splitErrors(
  result: { error: string; fields?: Record<string, string> },
  shown: readonly string[],
): { fields: Record<string, string>; form: string | null } {
  const fields: Record<string, string> = {};
  let form: string | null = null;
  for (const [key, message] of Object.entries(result.fields ?? {})) {
    if (shown.includes(key)) fields[key] = message;
    else form ??= message;
  }
  return { fields, form: form ?? (Object.keys(fields).length === 0 ? result.error : null) };
}
