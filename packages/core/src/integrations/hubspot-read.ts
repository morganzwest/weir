// Reading a HubSpot connection and publishing what it finds (D-218), shared by the poller and the
// webhook sync job (D-238), so a message is published by exactly one code path whichever way it
// arrived: guest messages become `guest.message.received` (with attachment metadata, D-239), new
// tickets `hubspot.ticket.created`. A message or ticket already published is recognised by its
// idempotency key and skipped, so a webhook and a poll reading the same message publish it once.
// Every event goes through gateway.publish() (golden rule 2) with the connection as a verified
// `integration` principal; guest words never reach logs, spans or the ledger (D-95).
//
// D-242: the token comes from the HubSpot token broker. An OAuth access token is renewed here when
// it has less than BACKGROUND_VALIDITY_MS left, so these background jobs keep it fresh and flow
// steps and channel adapters nearly never renew it themselves.
//
// A message or ticket the gateway refuses only for its rate limit is not done: reading stops there
// and says how long to wait, so the next poll or job publishes it, in order. Any other refusal is
// final and is not published again.
//
// D-321: an email HubSpot cut to its newest reply is read whole (a few per read), so the agent gets
// the newest reply first and the quoted or forwarded email after it, with the email's subject.

import {
  type HubspotConnectionId,
  hubspotConnections,
  hubspotCredentialStore,
  isId,
  type OrgId,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  blockedError,
  type GatewayDeps,
  type PublishResult,
  publish,
  resolveIdempotencyKey,
  systemClock,
} from '@weir/gateway';
import {
  channelKindsOf,
  type FetchLike,
  getHubspotContact,
  getOriginalMessageText,
  guestText,
  HubspotAuthError,
  type HubspotContact,
  type HubspotMessage,
  type HubspotOAuthClient,
  type HubspotOptions,
  type HubspotThread,
  type HubspotTicket,
  type HubspotTokenBroker,
  hubspotChannelLabel,
  hubspotLinks,
  hubspotTokenBroker,
  IntegrationHttpError,
  isTruncatedMessage,
  listHubspotChannelAccounts,
  personReplied,
  senderOf,
  stripEmailBanners,
} from '@weir/integrations';
import {
  Conflict,
  composeEmailMessage,
  type GatewayCheckName,
  GUEST_MESSAGE_EVENT,
  GUEST_SUBJECT_MAX_CHARS,
  HUBSPOT_TICKET_EVENT,
  type HubspotChannelKind,
  hubspotConversationId,
  hubspotInboxKey,
  INBOX_KEY_PATTERN,
  INTEGRATION_COPY,
  INTEGRATION_LIMITS,
  RateLimited,
  readHubspotChannelAccounts,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, gte, not, or, sql } from 'drizzle-orm';
import { claimConversation } from '../channels/webchat';

const COPY = INTEGRATION_COPY.hubspot;
const { events } = schema;

type HubspotConnectionRow = typeof hubspotConnections.$inferSelect;

export interface HubspotPollTargetRef {
  orgId: string;
  workspaceId: string;
  connectionId: string;
}

export interface HubspotPollDeps {
  vault: Vault;
  /** D-242: the HubSpot app, to renew OAuth tokens (null or absent: not set up on this server). */
  oauth?: HubspotOAuthClient | null;
  fetch?: FetchLike;
  baseUrl?: string;
  clock?: { now(): Date };
  /** Gateway overrides (tests). */
  gateway?: Partial<GatewayDeps>;
  logger?: Logger;
  signal?: AbortSignal;
}

/** Everything one read of a connection needs. */
export interface HubspotReader {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: HubspotConnectionId;
  row: HubspotConnectionRow;
  token: string;
  /** D-242: an OAuth token, which a 401 may renew. */
  renewable: boolean;
  broker: HubspotTokenBroker;
  options: HubspotOptions;
  /** A system actor for the connection's own rows and the event index. */
  base: TenantCtx;
  deps: HubspotPollDeps;
  clock: { now(): Date };
  /** Channel IDs to kinds, from the connection's channel accounts (D-237). */
  kinds: Map<string, HubspotChannelKind>;
  /** D-321: whole emails this read may still fetch (ORIGINAL_FETCHES_PER_READ at first). */
  originalFetchesLeft: number;
}

const POLL_ACTOR = { kind: 'system', id: 'hubspot.poll', label: 'HubSpot' } as const;

/** How often the poller reads the account's channel accounts again (D-237). */
const CHANNELS_REFRESH_MS = 60 * 60_000;

/**
 * D-321: at most this many cut emails are read whole per poll or webhook sync; the rest keep the
 * newest reply HubSpot gave, so one busy inbox cannot hold up the read.
 */
const ORIGINAL_FETCHES_PER_READ = 5;

/** D-242: background jobs renew an OAuth access token with less than this left (of 30 minutes). */
const BACKGROUND_VALIDITY_MS = 10 * 60_000;

/** D-242: the token broker for core callers (the poller, the webhook sync, the console). */
export function coreHubspotBroker(
  deps: Pick<HubspotPollDeps, 'vault' | 'oauth' | 'fetch' | 'baseUrl' | 'signal'>,
  clock: { now(): Date },
): HubspotTokenBroker {
  return hubspotTokenBroker({
    store: hubspotCredentialStore(deps.vault),
    oauth: deps.oauth ?? null,
    now: () => clock.now().getTime(),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.baseUrl ? { baseUrl: deps.baseUrl } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
}

/**
 * The active connection of a poll target or webhook job, with its token opened; the status when
 * it is not active, `gone` when it was deleted or the IDs are malformed, and `active` when its
 * OAuth token could not be renewed just now (nothing is read this time).
 */
export async function openReader(
  target: HubspotPollTargetRef,
  deps: HubspotPollDeps,
): Promise<HubspotReader | { status: 'active' | 'paused' | 'failed' | 'gone' }> {
  if (
    !isId('org', target.orgId) ||
    !isId('ws', target.workspaceId) ||
    !isId('hsc', target.connectionId)
  ) {
    return { status: 'gone' };
  }
  const orgId = target.orgId as OrgId;
  const workspaceId = target.workspaceId as WorkspaceId;
  const connectionId = target.connectionId as HubspotConnectionId;
  const base: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: POLL_ACTOR };
  const row = await withTenant(base, (tx) =>
    tx
      .select()
      .from(hubspotConnections)
      .where(eq(hubspotConnections.id, connectionId))
      .then((rows) => rows[0]),
  );
  if (!row) return { status: 'gone' };
  if (row.status !== 'active') return { status: row.status };
  const clock = deps.clock ?? systemClock;
  const broker = coreHubspotBroker(deps, clock);
  let access: Awaited<ReturnType<HubspotTokenBroker['access']>>;
  try {
    access = await broker.access(
      { orgId, workspaceId, connectionId },
      { minValidityMs: BACKGROUND_VALIDITY_MS },
    );
  } catch (error) {
    if (error instanceof HubspotAuthError && error.reason === 'gone') return { status: 'gone' };
    if (!(error instanceof IntegrationHttpError)) throw error;
    // The renewal was refused or HubSpot's sign-in did not answer: say so on the connection.
    const { failed } = await recordRowFailure(base, connectionId, clock, error, deps.logger);
    return { status: failed ? 'failed' : 'active' };
  }
  return {
    orgId,
    workspaceId,
    connectionId,
    row,
    token: access.token,
    renewable: access.renewable,
    broker,
    options: {
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.baseUrl ? { baseUrl: deps.baseUrl } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    },
    base,
    deps,
    clock,
    kinds: channelKindsOf(readHubspotChannelAccounts(row.channelAccounts)),
    originalFetchesLeft: ORIGINAL_FETCHES_PER_READ,
  };
}

const integrationOf = (reader: HubspotReader) => ({
  tenant: {
    orgId: reader.orgId,
    workspaceIds: [reader.workspaceId],
    actor: { kind: 'integration', id: reader.connectionId, label: reader.row.name },
  } satisfies TenantCtx,
  principal: {
    kind: 'integration',
    integration: 'hubspot',
    connectionId: reader.connectionId,
    workspaceId: reader.workspaceId,
  } as const,
  source: { kind: 'channel', id: reader.connectionId, label: reader.row.name } as const,
});

/** What publishing one thread's messages or one ticket came to. */
export interface HubspotPublished {
  /** Events the gateway accepted. */
  accepted: number;
  /**
   * Seconds until the gateway has room again, when its rate limit refused an item: that item and
   * those after it still wait, so the caller keeps its place and comes back.
   */
  retryAfterSeconds?: number;
}

/** The gateway's wait when its rate limit refused the event; null for every other outcome. */
function rateLimitWait(result: PublishResult): number | null {
  if (result.accepted) return null;
  const error = blockedError(result);
  return error instanceof RateLimited ? error.retryAfter : null;
}

const RATE_LIMIT_FAILED = JSON.stringify([
  { k: 'Rate limit' satisfies GatewayCheckName, ok: false },
]);

/** An event only the gateway's rate limit blocked: its message or ticket still waits. */
const rateLimited = sql`(${events.status} = 'blocked' and ${events.checks} @> ${RATE_LIMIT_FAILED}::jsonb)`;

/**
 * Idempotency keys of a conversation's messages that are done: accepted, or blocked for a lasting
 * reason (the conversation index).
 */
async function settledConversationKeys(
  reader: HubspotReader,
  conversationId: string,
): Promise<Set<string>> {
  const rows = await withTenant(reader.base, (tx) =>
    tx
      .select({ key: events.idempotencyKey })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, reader.workspaceId),
          sql`${events.meta} ? 'conversationId'`,
          sql`${events.meta}->>'conversationId' = ${conversationId}`,
          not(rateLimited),
        ),
      ),
  );
  return new Set(rows.flatMap((row) => (row.key ? [row.key] : [])));
}

/**
 * True when the ticket is done: an event with its `key` was accepted, or blocked for a lasting
 * reason (tickets have no conversation). Blocked events are looked up since the ticket was created.
 */
async function ticketSettled(
  reader: HubspotReader,
  ticket: HubspotTicket,
  key: string,
): Promise<boolean> {
  const [row] = await withTenant(reader.base, (tx) =>
    tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, reader.workspaceId),
          eq(events.idempotencyKey, key),
          or(
            eq(events.status, 'accepted'),
            and(
              eq(events.status, 'blocked'),
              gte(events.ts, new Date(ticket.createdAt).toISOString()),
              not(rateLimited),
            ),
          ),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

/**
 * What the agent reads of a guest message (D-321). HubSpot cuts an email to its newest reply; the
 * whole email is read (within the read's budget) so the agent gets the newest reply first and the
 * quoted or forwarded email after it as earlier context. When the whole email cannot be read, the
 * cut text is kept. Mail-client banners are removed either way.
 */
async function messageText(
  reader: HubspotReader,
  threadId: string,
  message: HubspotMessage,
): Promise<string | null> {
  const given = guestText(message);
  if (isTruncatedMessage(message) && reader.originalFetchesLeft > 0) {
    reader.originalFetchesLeft -= 1;
    try {
      const original = await getOriginalMessageText(
        reader.token,
        threadId,
        message.id,
        reader.options,
      );
      if (original) return composeEmailMessage(given, original, INTEGRATION_LIMITS.messageMax);
    } catch (error) {
      if (reader.deps.signal?.aborted) throw error;
      // Never HubSpot's words or the guest's: the connection and a code only (D-95).
      reader.deps.logger?.warn(
        {
          connectionId: reader.connectionId,
          code: error instanceof IntegrationHttpError ? error.code : 'unknown',
        },
        'hubspot original message unavailable',
      );
    }
  }
  return given ? stripEmailBanners(given).trim() || null : null;
}

/**
 * The email subject of a guest message (D-321): its own, else the newest subject of an earlier
 * message on the same channel of the thread (an email reply HubSpot gives without one). Null for
 * chat, SMS and WhatsApp messages, which have none.
 */
function subjectOf(message: HubspotMessage, all: readonly HubspotMessage[]): string | null {
  const own = message.subject?.trim();
  const subject =
    own ||
    [...all]
      .reverse()
      .find(
        (m) =>
          m.id !== message.id &&
          m.channelId !== null &&
          m.channelId === message.channelId &&
          Date.parse(m.createdAt) <= Date.parse(message.createdAt) &&
          m.subject?.trim(),
      )
      ?.subject?.trim();
  return subject ? subject.slice(0, GUEST_SUBJECT_MAX_CHARS) : null;
}

/**
 * Publishes the guest messages `fresh` of `thread` (oldest first) that are not done yet. `all` is
 * every message of the thread, for the hand-off rule. Stops at the first message the gateway's rate
 * limit refuses, so a conversation keeps its order.
 */
export async function publishThreadMessages(
  reader: HubspotReader,
  thread: HubspotThread,
  all: readonly HubspotMessage[],
  fresh: readonly HubspotMessage[],
): Promise<HubspotPublished> {
  const { row } = reader;
  if (fresh.length === 0) return { accepted: 0 };
  // D-218 hand-off: once a person from the team replied, the agent stays out of the thread.
  if (row.handoff && personReplied(all, row.replyAsActor)) return { accepted: 0 };
  const { tenant, principal, source } = integrationOf(reader);
  const conversationId = hubspotConversationId(row.portalId, thread.id);
  const settled = await settledConversationKeys(reader, conversationId);
  const inboxKey =
    thread.inboxId && INBOX_KEY_PATTERN.test(hubspotInboxKey(row.portalId, thread.inboxId))
      ? hubspotInboxKey(row.portalId, thread.inboxId)
      : undefined;
  let contact: HubspotContact | null | undefined;
  let accepted = 0;
  for (const message of fresh) {
    const basis = { kind: 'channel', conversationId, clientMessageId: message.id } as const;
    const key = resolveIdempotencyKey({ source, basis, explicitKey: undefined, replay: false });
    if (settled.has(key ?? '')) continue;
    const text = await messageText(reader, thread.id, message);
    // D-239: a photo without words is still a message; the attachments say what was sent.
    if (!text && message.attachments.length === 0) continue;
    const subject = subjectOf(message, all);
    const sender = senderOf(message);
    if ((!sender.name || (!sender.email && !sender.phone)) && thread.associatedContactId) {
      contact ??= await getHubspotContact(reader.token, thread.associatedContactId, reader.options);
    }
    const name = sender.name ?? contact?.name ?? 'HubSpot visitor';
    const email = sender.email ?? contact?.email ?? null;
    const phone = sender.phone ?? contact?.phone ?? null;
    try {
      const result = await publish(
        tenant,
        {
          workspaceId: reader.workspaceId,
          name: GUEST_MESSAGE_EVENT,
          data: {
            conversationId,
            channel: hubspotChannelLabel(message.channelId, reader.kinds),
            // An email's subject line, so the agent reads it with the message (D-321: often the
            // booking reference).
            ...(subject ? { subject } : {}),
            guestName: name.slice(0, 100),
            ...(email ? { email } : {}),
            ...(phone ? { phone } : {}),
            message: text ?? '',
            // D-239: metadata only; the file stays in HubSpot.
            ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
          },
          source,
          principal,
          idempotencyBasis: basis,
          // D-355: the inbox, so agents limited to some inboxes answer only those.
          meta: { conversationId, ...(inboxKey ? { inboxKey } : {}) },
        },
        {
          ...reader.deps.gateway,
          clock: reader.clock,
          prepare: claimConversation(reader.workspaceId, conversationId, reader.connectionId),
        },
      );
      const wait = rateLimitWait(result);
      if (wait !== null) return { accepted, retryAfterSeconds: wait };
      if (result.accepted) accepted += 1;
    } catch (error) {
      // Another source owns this conversation ID: nothing to answer here.
      if (error instanceof Conflict) continue;
      throw error;
    }
  }
  return { accepted };
}

/** Publishes `hubspot.ticket.created` for `ticket` unless it is done. */
export async function publishTicket(
  reader: HubspotReader,
  ticket: HubspotTicket,
): Promise<HubspotPublished> {
  const { row } = reader;
  const { tenant, principal, source } = integrationOf(reader);
  const basis = {
    kind: 'channel',
    conversationId: `hubspot-ticket-${row.portalId}-${ticket.id}`,
    clientMessageId: 'created',
  } as const;
  const key = resolveIdempotencyKey({ source, basis, explicitKey: undefined, replay: false });
  if (key && (await ticketSettled(reader, ticket, key))) return { accepted: 0 };
  const result = await publish(
    tenant,
    {
      workspaceId: reader.workspaceId,
      name: HUBSPOT_TICKET_EVENT,
      data: {
        ticketId: ticket.id,
        subject: ticket.subject,
        ...(ticket.description ? { description: ticket.description } : {}),
        ...(ticket.priority ? { priority: ticket.priority } : {}),
        ...(ticket.stage ? { stage: ticket.stage } : {}),
        url: hubspotLinks.ticket(row.uiDomain, row.portalId, ticket.id),
      },
      source,
      principal,
      idempotencyBasis: basis,
    },
    { ...reader.deps.gateway, clock: reader.clock },
  );
  const wait = rateLimitWait(result);
  if (wait !== null) return { accepted: 0, retryAfterSeconds: wait };
  return { accepted: result.accepted ? 1 : 0 };
}

/**
 * Reads the account's channel accounts again when they are older than CHANNELS_REFRESH_MS
 * (D-237), so message steps and labels follow channels added or removed in HubSpot.
 */
export async function refreshChannelsIfStale(reader: HubspotReader): Promise<void> {
  const readAt = reader.row.channelsReadAt ? Date.parse(reader.row.channelsReadAt) : 0;
  if (reader.clock.now().getTime() - readAt < CHANNELS_REFRESH_MS) return;
  const accounts = await listHubspotChannelAccounts(reader.token, reader.options);
  reader.kinds = channelKindsOf(accounts);
  await withTenant(reader.base, (tx) =>
    tx
      .update(hubspotConnections)
      .set({ channelAccounts: accounts, channelsReadAt: reader.clock.now().toISOString() })
      .where(eq(hubspotConnections.id, reader.connectionId)),
  );
}

/** The fixed copy for a refused or failed HubSpot call (never HubSpot's words). */
function hubspotFailure(error: IntegrationHttpError): {
  failed: boolean;
  lastError: string;
} {
  // D-242: the OAuth renewal itself failed.
  if (error instanceof HubspotAuthError && error.reason !== 'gone') {
    return {
      failed: true,
      lastError: error.reason === 'refused' ? COPY.oauthRefused : COPY.oauthNotConfigured,
    };
  }
  const failed = error.code === 'unauthorized' || error.code === 'forbidden';
  const lastError =
    error.code === 'unauthorized'
      ? COPY.tokenRefused
      : error.code === 'forbidden'
        ? COPY.scopeMissing(error.missingScope ?? 'conversations.read')
        : error.code === 'rate_limited'
          ? COPY.rateLimited
          : COPY.unreachable;
  return { failed, lastError };
}

/**
 * Records a failed read on the connection; a refused token stops it (`failed`). D-242: an OAuth
 * token HubSpot refused is renewed first; when that works the next read uses the new token and
 * nothing is recorded.
 */
export async function recordFailure(
  reader: HubspotReader,
  error: IntegrationHttpError,
): Promise<{ failed: boolean }> {
  if (reader.renewable && error.code === 'unauthorized' && !(error instanceof HubspotAuthError)) {
    try {
      const renewed = await reader.broker.access(
        { orgId: reader.orgId, workspaceId: reader.workspaceId, connectionId: reader.connectionId },
        { rejected: reader.token, minValidityMs: BACKGROUND_VALIDITY_MS },
      );
      if (renewed.token !== reader.token) return { failed: false };
    } catch (renewal) {
      if (!(renewal instanceof IntegrationHttpError)) throw renewal;
      return recordRowFailure(
        reader.base,
        reader.connectionId,
        reader.clock,
        renewal,
        reader.deps.logger,
      );
    }
  }
  return recordRowFailure(
    reader.base,
    reader.connectionId,
    reader.clock,
    error,
    reader.deps.logger,
  );
}

async function recordRowFailure(
  base: TenantCtx,
  connectionId: HubspotConnectionId,
  clock: { now(): Date },
  error: IntegrationHttpError,
  logger: Logger | undefined,
): Promise<{ failed: boolean }> {
  const { failed, lastError } = hubspotFailure(error);
  logger?.warn({ connectionId, code: error.code, status: error.status }, 'hubspot read failed');
  await withTenant(base, (tx) =>
    tx
      .update(hubspotConnections)
      .set({
        lastPolledAt: clock.now().toISOString(),
        lastError,
        ...(failed ? { status: 'failed' as const } : {}),
      })
      .where(eq(hubspotConnections.id, connectionId)),
  );
  return { failed };
}
