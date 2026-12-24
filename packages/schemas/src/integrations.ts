// Integrations (D-218 HubSpot help desk channel, D-219 Microsoft Teams notifications): the shapes,
// limits and copy shared by the core services, the engine and the console (Developers >
// Integrations). The HTTP clients live in @weir/integrations; secrets (the HubSpot token, the Teams
// webhook URL) are sealed by the vault and never appear in these views.

import { z } from 'zod';
import type { ContractRisk } from './contract';
import type { HubspotActionName } from './hubspot-actions';
import type { NotificationKind } from './notification';

export const INTEGRATION_LIMITS = {
  nameMin: 3,
  nameMax: 100,
  tokenMax: 500,
  urlMax: 2000,
  inboxesMax: 50,
  errorMax: 300,
  /** Inbound message text is cut to the web chat limit (D-124). */
  messageMax: 4000,
  /** Channel accounts kept per HubSpot connection (D-237). */
  channelAccountsMax: 200,
  /** HubSpot app client secrets (D-238). */
  appSecretMax: 200,
  /** Events read from one HubSpot webhook call (HubSpot sends at most 100). */
  webhookEventsMax: 100,
  /** Largest HubSpot webhook body the api reads (D-238). */
  webhookBodyMaxBytes: 256 * 1024,
  /** Attachments listed on one guest message (D-239). */
  attachmentsMax: 10,
} as const;

export const INTEGRATION_COPY = {
  nameShort: `Names need at least ${INTEGRATION_LIMITS.nameMin} characters.`,
  nameLong: `Names can be at most ${INTEGRATION_LIMITS.nameMax} characters.`,
  forbidden:
    'Your role does not allow this action. Ask an owner or admin of your organisation for access.',
  hubspot: {
    token: 'Paste the access token of your HubSpot private app. It starts with pat-.',
    replyAs: 'Choose the HubSpot user that replies are sent as.',
    notFound: 'HubSpot connection not found.',
    portalTaken: 'This HubSpot account is already connected to this workspace.',
    tokenRefused: 'HubSpot refused the token. Paste a new one.',
    scopeMissing: (scope: string) =>
      `The private app is missing the ${scope} scope. Add it in HubSpot and paste the token again.`,
    unreachable: 'HubSpot could not be reached. Try again in a minute.',
    rateLimited: 'HubSpot asked Weir to slow down. Try again in a minute.',
    replyAsUnknown: 'That HubSpot user is no longer in the account. Choose another.',
    inboxUnknown: 'One of the chosen inboxes is no longer in the account. Choose again.',
    /** D-356: "every inbox" is never implied by choosing none. */
    inboxesNeeded: 'Choose at least one inbox, or choose to read every inbox.',
    /** D-238: instant delivery through HubSpot webhooks. */
    appSecret:
      'Paste the client secret of your HubSpot app. It is on the Auth tab of the app, next to the access token.',
    appSecretNeeded: 'Paste the client secret of your HubSpot app to turn on instant delivery.',
    /** D-242: connections made with "Connect with HubSpot" (OAuth). */
    oauthRefused: 'HubSpot refused Weir’s access. Connect with HubSpot again.',
    oauthNotConfigured:
      'Weir cannot renew its access to HubSpot because the HubSpot app is not set up on this server. Ask whoever runs Weir to set WEIR_HUBSPOT_CLIENT_ID and WEIR_HUBSPOT_CLIENT_SECRET.',
    oauthUnavailable: 'Connect with HubSpot is not set up on this server. Use a private app token.',
    otherAccount: 'That token belongs to another HubSpot account. Connect it as a new account.',
    /** D-313: the "Create Weir event" workflow action reaches only Connect with HubSpot connections. */
    workflowActionsOAuthOnly:
      'HubSpot workflows can create Weir events only on connections made with Connect with HubSpot.',
  },
  teams: {
    url: 'Paste the URL of a Teams Workflows webhook. It starts with https:// and ends in logic.azure.com, api.powerplatform.com or webhook.office.com.',
    kinds: 'Choose at least one notification.',
    notFound: 'Teams channel not found.',
    refused: (status: number) =>
      `Teams refused the card (HTTP ${status}). Check the workflow is turned on and the URL is complete.`,
    unreachable: 'Teams could not be reached. Try again in a minute.',
    testTitle: 'Weir is connected',
    testBody: 'Approval notifications for this workspace will appear in this channel.',
  },
} as const;

export const integrationNameSchema = z
  .string()
  .trim()
  .min(INTEGRATION_LIMITS.nameMin, INTEGRATION_COPY.nameShort)
  .max(INTEGRATION_LIMITS.nameMax, INTEGRATION_COPY.nameLong);

// ---------------------------------------------------------------------------------------------
// HubSpot (D-218)

export const HUBSPOT_CONNECTION_STATUSES = ['active', 'paused', 'failed'] as const;
export type HubspotConnectionStatus = (typeof HUBSPOT_CONNECTION_STATUSES)[number];

/**
 * Scopes the private app needs (D-218). D-313: HubSpot replaced `tickets` with
 * `crm.objects.tickets.read` (and write and schema scopes, optional below).
 */
export const HUBSPOT_SCOPES = [
  'conversations.read',
  'conversations.write',
  'crm.objects.tickets.read',
  'crm.objects.contacts.read',
  'crm.objects.owners.read',
] as const;

/** How a connection signs in to HubSpot (D-242): a pasted private app token, or OAuth. */
export const HUBSPOT_AUTH_KINDS = ['private_app', 'oauth'] as const;
export type HubspotAuthKind = (typeof HUBSPOT_AUTH_KINDS)[number];

export const HUBSPOT_AUTH_KIND_LABELS: Readonly<Record<HubspotAuthKind, string>> = {
  private_app: 'Private app token',
  oauth: 'Connected with HubSpot',
};

/**
 * D-242: the scopes "Connect with HubSpot" asks for. HubSpot refuses an install whose required
 * scopes differ from the app's, so these must equal `requiredScopes` and `optionalScopes` in
 * apps/hubspot-weir/src/app/app-hsmeta.json (D-313; a schemas test compares them). `oauth` is
 * HubSpot's own scope for apps that use OAuth. D-313: the Create Weir event workflow action needs
 * no workflow scope, since Weir never calls HubSpot's workflows API (it answers each call at once).
 */
export const HUBSPOT_OAUTH_SCOPES = ['oauth', ...HUBSPOT_SCOPES] as const;

/**
 * D-243: optional scopes for CRM write actions; an account may grant them or not. D-313: ticket
 * writes need `crm.objects.tickets.write`, and creating a ticket adds Weir's key property
 * (`crm.schemas.tickets.*`).
 */
export const HUBSPOT_OAUTH_OPTIONAL_SCOPES = [
  'crm.objects.contacts.write',
  'crm.objects.companies.write',
  'crm.objects.deals.write',
  'crm.objects.tickets.write',
  'crm.schemas.tickets.read',
  'crm.schemas.tickets.write',
] as const;

/** Where HubSpot sends the person back after "Connect with HubSpot" (one URL per deployment). */
export const HUBSPOT_OAUTH_CALLBACK_PATH = '/api/integrations/hubspot/callback';

/** D-242: what the "Connect with HubSpot" cookie seals: who started it, where, and until when. */
export const hubspotInstallStateSchema = z.strictObject({
  v: z.literal(1),
  state: z.string().min(32).max(100),
  /** sha256 hex of the session ID. */
  session: z.string().regex(/^[0-9a-f]{64}$/),
  userId: z.string().min(1).max(100),
  orgId: z.string().min(1).max(100),
  workspaceId: z.string().min(1).max(100),
  /** Epoch milliseconds. */
  exp: z.number().int(),
});
export type HubspotInstallState = z.infer<typeof hubspotInstallStateSchema>;

/** D-242: the workspace route the callback resolves first (organisation slug, workspace ID). */
export const hubspotInstallRouteSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

/** D-242: why "Connect with HubSpot" did not finish, as the integrations page says it. */
export const HUBSPOT_INSTALL_FAILURES = ['expired', 'denied', 'failed', 'no_users'] as const;
export type HubspotInstallFailure = (typeof HUBSPOT_INSTALL_FAILURES)[number];

export const HUBSPOT_INSTALL_FAILURE_COPY: Readonly<Record<HubspotInstallFailure, string>> = {
  expired: 'The HubSpot sign-in took too long or was started elsewhere. Try again.',
  denied: 'HubSpot was not connected because access was not allowed.',
  failed: 'HubSpot did not finish connecting. Try again.',
  no_users: 'HubSpot listed no users for this account, so Weir has no one to reply as.',
};

/** The event a new HubSpot ticket publishes (D-218). Messages publish `guest.message.received`. */
export const HUBSPOT_TICKET_EVENT = 'hubspot.ticket.created';

/** Conversations named with this prefix belong to HubSpot connections (D-218). */
export const HUBSPOT_CONVERSATION_PREFIX = 'hubspot-';

/** The conversation ID of a HubSpot thread: unique per portal, so per workspace. */
export const hubspotConversationId = (portalId: string, threadId: string): string =>
  `${HUBSPOT_CONVERSATION_PREFIX}${portalId}-${threadId}`;

/** The thread of a HubSpot conversation ID, or null when it is not one. */
export function hubspotThreadOf(
  conversationId: string,
): { portalId: string; threadId: string } | null {
  const match = /^hubspot-(\d{1,20})-(\d{1,30})$/.exec(conversationId);
  return match?.[1] && match[2] ? { portalId: match[1], threadId: match[2] } : null;
}

/** Channels a conversation's replies are delivered on (D-106, D-124, D-218). */
export type ConversationChannel = 'webchat' | 'hubspot';

/** Which channel delivers replies to `conversationId`: HubSpot's prefix, else web chat. */
export const conversationChannel = (conversationId: string): ConversationChannel =>
  conversationId.startsWith(HUBSPOT_CONVERSATION_PREFIX) ? 'hubspot' : 'webchat';

// ---------------------------------------------------------------------------------------------
// HubSpot channels (D-237): what a connected account's inboxes can send and receive on.

/** HubSpot's channels, as Weir names them. */
export const HUBSPOT_CHANNEL_KINDS = [
  'chat',
  'messenger',
  'email',
  'form',
  'whatsapp',
  'sms',
  'other',
] as const;
export type HubspotChannelKind = (typeof HUBSPOT_CHANNEL_KINDS)[number];

export const HUBSPOT_CHANNEL_KIND_LABELS: Readonly<Record<HubspotChannelKind, string>> = {
  chat: 'Live chat',
  messenger: 'Facebook Messenger',
  email: 'Email',
  form: 'Forms',
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  other: 'Other',
};

/** Message step channels that deliver only through HubSpot (D-237). */
export const HUBSPOT_SEND_CHANNELS = ['whatsapp', 'sms', 'email'] as const;
export type HubspotSendChannel = (typeof HUBSPOT_SEND_CHANNELS)[number];

export const isHubspotSendChannel = (value: unknown): value is HubspotSendChannel =>
  typeof value === 'string' && (HUBSPOT_SEND_CHANNELS as readonly string[]).includes(value);

/** A channel account: one connected email address, WhatsApp number, SMS number or chat. */
export interface HubspotChannelAccount {
  id: string;
  channelId: string;
  kind: HubspotChannelKind;
  /** HubSpot's name for it, such as the inbox address or the number's label. */
  name: string;
  inboxId: string | null;
  active: boolean;
}

const channelAccountSchema = z.strictObject({
  id: z.string().regex(/^\d{1,30}$/),
  channelId: z.string().regex(/^\d{1,20}$/),
  kind: z.enum(HUBSPOT_CHANNEL_KINDS),
  name: z.string().max(200),
  inboxId: z
    .string()
    .regex(/^\d{1,20}$/)
    .nullable(),
  active: z.boolean(),
});

/** Stored channel accounts (`hubspot_connections.channel_accounts`); unreadable entries are dropped. */
export function readHubspotChannelAccounts(value: unknown): HubspotChannelAccount[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, INTEGRATION_LIMITS.channelAccountsMax).flatMap((entry) => {
    const parsed = channelAccountSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * D-356: the inboxes a connection reads: `'all'` (every inbox, including ones added later, only
 * when the admin chose it) or the chosen inbox IDs. An empty list reads no inbox: never "all".
 */
export type HubspotInboxScope = 'all' | readonly string[];

export function hubspotInboxScope(connection: {
  allInboxes: boolean;
  inboxIds: readonly string[];
}): HubspotInboxScope {
  return connection.allInboxes ? 'all' : connection.inboxIds;
}

/** D-356: whether a connection with `scope` reads the inbox `inboxId` (null: not in an inbox). */
export function hubspotReadsInbox(scope: HubspotInboxScope, inboxId: string | null): boolean {
  return scope === 'all' || (inboxId !== null && scope.includes(inboxId));
}

/** D-356: true while a connection reads no inbox (set-up not finished). */
export const hubspotReadsNoInbox = (scope: HubspotInboxScope): boolean =>
  scope !== 'all' && scope.length === 0;

/**
 * The active channel accounts a connection sends `channel` on: those in the inboxes it reads
 * (D-356), oldest account first as HubSpot lists them.
 */
export function hubspotSendAccounts(
  accounts: readonly HubspotChannelAccount[],
  scope: HubspotInboxScope,
  channel: HubspotSendChannel,
): HubspotChannelAccount[] {
  return accounts.filter(
    (account) =>
      account.active && account.kind === channel && hubspotReadsInbox(scope, account.inboxId),
  );
}

/** The send channels a connection has (D-237), in HUBSPOT_SEND_CHANNELS order. */
export function hubspotSendChannels(
  accounts: readonly HubspotChannelAccount[],
  scope: HubspotInboxScope,
): HubspotSendChannel[] {
  return HUBSPOT_SEND_CHANNELS.filter(
    (channel) => hubspotSendAccounts(accounts, scope, channel).length > 0,
  );
}

/** A connection a flow's message step may send through (inspector picker, D-237). */
export interface HubspotSendConnection {
  id: string;
  name: string;
  status: HubspotConnectionStatus;
  /** Active accounts of the send channels in the answered inboxes. */
  accounts: { id: string; kind: HubspotSendChannel; name: string }[];
}

// ---------------------------------------------------------------------------------------------
// Attachments of guest messages (D-239): metadata only, never the file.

export interface GuestAttachment {
  /** The file name, or a name made from its type ("Image"). */
  name: string;
  /** A MIME type when HubSpot gives one, else HubSpot's kind in lower case (`image`, `audio`). */
  type: string;
  /** Bytes, when known. */
  size?: number;
  /** HubSpot's file ID, when it gives one. */
  fileId?: string;
  /** HubSpot's link to the file, when it gives one. */
  url?: string;
}

/** Name and type of each attachment of a guest message's data, read leniently (agent prompts). */
export function guestAttachmentsOf(
  data: Readonly<Record<string, unknown>>,
): { name: string; type: string }[] {
  const list = data.attachments;
  if (!Array.isArray(list)) return [];
  return list.slice(0, INTEGRATION_LIMITS.attachmentsMax).flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const { name, type } = entry as { name?: unknown; type?: unknown };
    if (typeof name !== 'string' || name.trim() === '') return [];
    return [
      {
        name: name.trim().slice(0, 200),
        type: typeof type === 'string' && type.trim() !== '' ? type.trim().slice(0, 100) : 'file',
      },
    ];
  });
}

export const hubspotTokenSchema = z
  .string()
  .trim()
  .min(10, INTEGRATION_COPY.hubspot.token)
  .max(INTEGRATION_LIMITS.tokenMax, INTEGRATION_COPY.hubspot.token)
  .regex(/^[A-Za-z0-9_-]+$/, INTEGRATION_COPY.hubspot.token);

/** A HubSpot app's client secret, which signs its webhook calls (D-238). */
export const hubspotAppSecretSchema = z
  .string()
  .trim()
  .min(16, INTEGRATION_COPY.hubspot.appSecret)
  .max(INTEGRATION_LIMITS.appSecretMax, INTEGRATION_COPY.hubspot.appSecret)
  .regex(/^[A-Za-z0-9_-]+$/, INTEGRATION_COPY.hubspot.appSecret);

/** HubSpot actor of a user: `A-<userId>`. */
export const hubspotActorSchema = z
  .string()
  .regex(/^A-\d{1,20}$/, INTEGRATION_COPY.hubspot.replyAs);

const inboxIdsSchema = z
  .array(z.string().regex(/^\d{1,20}$/))
  .max(INTEGRATION_LIMITS.inboxesMax)
  .default([]);

/** Step 1 in the console: check a token and list what it can see (nothing is stored). */
export const inspectHubspotTokenSchema = z.strictObject({ token: hubspotTokenSchema });
export type InspectHubspotTokenInput = z.input<typeof inspectHubspotTokenSchema>;

export const createHubspotConnectionSchema = z
  .strictObject({
    name: integrationNameSchema.default('HubSpot'),
    token: hubspotTokenSchema,
    replyAs: hubspotActorSchema,
    inboxIds: inboxIdsSchema,
    /** D-356: every inbox, including inboxes added later. Never implied by an empty list. */
    allInboxes: z.boolean().default(false),
    tickets: z.boolean().default(true),
    handoff: z.boolean().default(true),
  })
  .superRefine((input, ctx) => {
    if (!input.allInboxes && input.inboxIds.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['inboxIds'],
        message: INTEGRATION_COPY.hubspot.inboxesNeeded,
      });
    }
  });
export type CreateHubspotConnectionInput = z.input<typeof createHubspotConnectionSchema>;

export const updateHubspotConnectionSchema = z.strictObject({
  name: integrationNameSchema.optional(),
  /** A new token for the same HubSpot account (a failed connection becomes active again). */
  token: hubspotTokenSchema.optional(),
  replyAs: hubspotActorSchema.optional(),
  inboxIds: z
    .array(z.string().regex(/^\d{1,20}$/))
    .max(INTEGRATION_LIMITS.inboxesMax)
    .optional(),
  /** D-356: read every inbox. The result must read every inbox or at least one chosen inbox. */
  allInboxes: z.boolean().optional(),
  tickets: z.boolean().optional(),
  handoff: z.boolean().optional(),
  status: z.enum(['active', 'paused']).optional(),
  /**
   * D-238: instant delivery through HubSpot webhooks. Turning it on needs `appSecret` (or one
   * already stored); turning it off deletes the stored secret.
   */
  webhooks: z.boolean().optional(),
  appSecret: hubspotAppSecretSchema.optional(),
  /** D-313: HubSpot workflows may create Weir events through this connection (OAuth only). */
  workflowActions: z.boolean().optional(),
});
export type UpdateHubspotConnectionInput = z.input<typeof updateHubspotConnectionSchema>;

export interface HubspotUserOption {
  /** `A-<userId>`. */
  actorId: string;
  name: string;
  email: string | null;
}

export interface HubspotInboxOption {
  id: string;
  name: string;
}

/** What a token can see: the account, its users, inboxes and channel accounts (D-237). */
export interface HubspotTokenInspection {
  portalId: string;
  uiDomain: string;
  users: HubspotUserOption[];
  inboxes: HubspotInboxOption[];
  channelAccounts: HubspotChannelAccount[];
}

/** D-243: a built-in CRM action of a connection, as Settings > Integrations shows it. */
export interface HubspotActionView {
  name: HubspotActionName;
  title: string;
  description: string;
  enabled: boolean;
  /** `<prefix>.<action>`, once the connection has a prefix. */
  contractName: string | null;
  contractId: string | null;
  /** The tier in force: the admin's override, else the action's own. */
  risk: ContractRisk;
  suggestedRisk: ContractRisk;
  riskOverride: ContractRisk | null;
  requireApproval: boolean;
  /** HubSpot scopes the action needs. */
  scopes: string[];
  /** OAuth connections only: needed scopes HubSpot did not grant. */
  missingScopes: string[];
}

export interface HubspotConnectionView {
  id: string;
  name: string;
  /** D-242: a private app token or "Connect with HubSpot". */
  authKind: HubspotAuthKind;
  /** D-242: scopes HubSpot granted (OAuth connections; empty for private app tokens). */
  scopes: string[];
  /** D-243: names the connection's action contracts, `<prefix>.<action>`; set on first enable. */
  actionPrefix: string | null;
  /** D-243: the built-in CRM actions and whether each is on. */
  actions: HubspotActionView[];
  portalId: string;
  uiDomain: string;
  replyAs: string;
  replyAsName: string;
  inboxIds: string[];
  /** D-356: reads every inbox, including inboxes added later. */
  allInboxes: boolean;
  tickets: boolean;
  handoff: boolean;
  status: HubspotConnectionStatus;
  lastPolledAt: string | null;
  lastError: string | null;
  createdAt: string;
  /** D-237: the account's channel accounts as last read. */
  channelAccounts: HubspotChannelAccount[];
  /** D-238: HubSpot calls Weir for new messages; polling continues as a slower fallback. */
  webhooks: boolean;
  lastWebhookAt: string | null;
  /** D-313: HubSpot workflows may create Weir events (the "Create Weir event" action). */
  workflowActions: boolean;
  lastWorkflowActionAt: string | null;
}

/** Path of a connection's webhook endpoint on the api (D-238). */
export const hubspotWebhookPath = (connectionId: string): string =>
  `/v1/hooks/hubspot/${connectionId}`;

/** HubSpot webhook subscriptions Weir reads (D-238). */
export const HUBSPOT_WEBHOOK_SUBSCRIPTIONS = [
  'conversation.newMessage',
  'ticket.creation',
] as const;

// ---------------------------------------------------------------------------------------------
// Microsoft Teams (D-219)

/** Notices a Teams channel may receive, in the order the console lists them. */
export const TEAMS_NOTICE_KINDS = [
  'approval_needed',
  'approval_decided',
  'approval_sla_breached',
  'run_failed',
  'event_blocked',
  // D-284: spend alert rules that reached their amount or budget share.
  'spend_alert',
  // D-275: hand-off cards ("Open in Weir" leads to the hand-off).
  'handoff_requested',
] as const satisfies readonly NotificationKind[];
export type TeamsNoticeKind = (typeof TEAMS_NOTICE_KINDS)[number];

export const TEAMS_NOTICE_LABELS: Readonly<Record<TeamsNoticeKind, string>> = {
  approval_needed: 'Approval needed',
  approval_decided: 'Approval approved or rejected',
  approval_sla_breached: 'Approval past its SLA',
  run_failed: 'Run failed',
  event_blocked: 'Event blocked by a guardrail',
  spend_alert: 'Spend alert reached',
  handoff_requested: 'Hand-off to a person',
};

export const TEAMS_DEFAULT_KINDS: readonly TeamsNoticeKind[] = [
  'approval_needed',
  'approval_decided',
  'approval_sla_breached',
  'handoff_requested',
];

export const NOTIFICATION_TARGET_STATUSES = ['active', 'paused'] as const;
export type NotificationTargetStatus = (typeof NOTIFICATION_TARGET_STATUSES)[number];

/** Hosts Teams Workflows (and the retiring Office 365 connectors) post from (D-219). */
const TEAMS_HOST_SUFFIXES = ['.logic.azure.com', '.api.powerplatform.com', '.webhook.office.com'];

/** The parsed webhook URL when it is an https URL on a Teams Workflows host, else null. */
export function parseTeamsWebhookUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (!TEAMS_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) {
    return null;
  }
  return url;
}

export const teamsWebhookUrlSchema = z
  .string()
  .trim()
  .max(INTEGRATION_LIMITS.urlMax, INTEGRATION_COPY.teams.url)
  .refine((value) => parseTeamsWebhookUrl(value) !== null, INTEGRATION_COPY.teams.url);

const teamsKindsSchema = z
  .array(z.enum(TEAMS_NOTICE_KINDS))
  .min(1, INTEGRATION_COPY.teams.kinds)
  .transform((kinds) => TEAMS_NOTICE_KINDS.filter((kind) => kinds.includes(kind)));

export const createTeamsTargetSchema = z.strictObject({
  name: integrationNameSchema,
  url: teamsWebhookUrlSchema,
  kinds: teamsKindsSchema.default([...TEAMS_DEFAULT_KINDS]),
});
export type CreateTeamsTargetInput = z.input<typeof createTeamsTargetSchema>;

export const updateTeamsTargetSchema = z.strictObject({
  name: integrationNameSchema.optional(),
  url: teamsWebhookUrlSchema.optional(),
  kinds: teamsKindsSchema.optional(),
  status: z.enum(NOTIFICATION_TARGET_STATUSES).optional(),
});
export type UpdateTeamsTargetInput = z.input<typeof updateTeamsTargetSchema>;

export interface TeamsTargetView {
  id: string;
  name: string;
  /** The webhook's host only; the URL itself is a secret. */
  urlHost: string;
  kinds: TeamsNoticeKind[];
  status: NotificationTargetStatus;
  lastDeliveredAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export const teamsTargetSecretPurpose = (id: string): string => `notification-target:${id}`;
export const hubspotTokenPurpose = (id: string): string => `hubspot-connection:${id}`;
/** D-238: the HubSpot app's client secret, which signs webhook calls. */
export const hubspotWebhookSecretPurpose = (id: string): string => `hubspot-webhook:${id}`;
/** D-242: an OAuth connection's refresh token (the access token uses hubspotTokenPurpose). */
export const hubspotRefreshTokenPurpose = (id: string): string => `hubspot-refresh:${id}`;
/** D-242: the state of a "Connect with HubSpot" sign-in, sealed into a short-lived cookie. */
export const HUBSPOT_INSTALL_STATE_PURPOSE = 'hubspot-install-state';
