// The HubSpot channel adapter (D-218): replies to `hubspot-<portal>-<thread>` conversations are
// sent into the HubSpot thread, as the connection's reply-as user, on the channel of the thread's
// latest guest message (chat, email, WhatsApp...).
//
// One `conversation_messages` row per workspace and side-effect key is written first (D-106), so
// a repeated attempt finds it. HubSpot has no idempotency key: when an earlier attempt wrote the row
// but did not record HubSpot's message ID (it crashed after posting, or before), the thread is read
// and an outgoing message from the same user with the same text since the row was written is
// adopted instead of posting again. Test runs (D-32) store the row and send nothing.
//
// D-240: replies on SMS and WhatsApp threads are plain text, and an SMS reply longer than
// SMS_MAX_CHARS is not sent. HubSpot does not send WhatsApp messages from a connected WhatsApp
// Business account through its API, so a refused WhatsApp reply names that (D-237).
//
// D-242: the token comes from the HubSpot token broker. An OAuth token HubSpot refused is renewed
// and the reply fails as retryable, so the next attempt (same key, so never sent twice) uses the
// new token. The broker saves a renewed token in its own transaction (the poller nearly always
// renews first).

import {
  conversationMessages,
  hubspotConnections,
  hubspotCredentialStore,
  newId,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import {
  alreadySent,
  channelKindsOf,
  type FetchLike,
  HubspotAuthError,
  type HubspotOAuthClient,
  type HubspotRef,
  type HubspotTokenBroker,
  hubspotChannelKind,
  hubspotTokenBroker,
  IntegrationHttpError,
  latestIncoming,
  listThreadMessages,
  replyBody,
  sendThreadMessage,
} from '@weir/integrations';
import {
  hubspotThreadOf,
  INTEGRATION_COPY,
  readHubspotChannelAccounts,
  SMS_MAX_CHARS,
} from '@weir/schemas';
import type { Vault } from '@weir/vault';
import { and, asc, eq, sql } from 'drizzle-orm';
import { type ChannelAdapter, ChannelError } from './types';

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

export const HUBSPOT_CHANNEL_COPY = {
  notHubspot: 'This conversation is not a HubSpot conversation.',
  removed:
    'The HubSpot account of this conversation is no longer connected, so the reply was not sent.',
  paused: 'The HubSpot connection is paused, so the reply was not sent.',
  noGuestMessage: 'The HubSpot thread has no guest message to answer.',
  threadGone: 'The HubSpot thread no longer exists.',
  refused: 'HubSpot refused the reply.',
  unavailable: 'HubSpot did not answer. The reply will be tried again.',
  unreadable: "The HubSpot token can't be opened. Paste it again in Settings > Integrations.",
  smsTooLong: `The reply is longer than ${SMS_MAX_CHARS.toLocaleString('en-GB')} characters, the most HubSpot sends as one SMS reply, so it was not sent.`,
  whatsappRefused:
    'HubSpot does not let apps send WhatsApp messages through its API, so the reply was not sent. Reply from the HubSpot inbox instead.',
} as const;

export interface HubspotAdapterOptions {
  /** Opens the connection's token (the engine's vault). */
  vault: Vault;
  /** D-242: the HubSpot app, to renew OAuth tokens (null: not set up on this server). */
  oauth?: HubspotOAuthClient | null;
  /** Tests only. */
  fetch?: FetchLike;
  baseUrl?: string;
  oauthBaseUrl?: string;
}

/** D-242: why the broker gave no token, as the step says it. */
function accessErrorOf(error: unknown, unreadable: string, removed: string): ChannelError {
  if (error instanceof HubspotAuthError) {
    if (error.reason === 'gone') return new ChannelError(removed, { retryable: false });
    return new ChannelError(
      error.reason === 'refused'
        ? INTEGRATION_COPY.hubspot.oauthRefused
        : INTEGRATION_COPY.hubspot.oauthNotConfigured,
      { retryable: false },
    );
  }
  if (error instanceof IntegrationHttpError) return channelErrorOf(error);
  return new ChannelError(unreadable, { retryable: false });
}

export interface HubspotAccessHandle {
  token: string;
  /**
   * The error to throw for `error`: when HubSpot refused an OAuth token, the token is renewed
   * and the attempt fails as retryable, so the next one uses the new token.
   */
  failure(error: unknown): Promise<ChannelError>;
}

/** D-242: the connection's token from the token broker, or a ChannelError. */
export async function openHubspotAccess(
  options: HubspotAdapterOptions,
  ref: HubspotRef,
  message: { now: Date; signal: AbortSignal },
  copy: { unreadable: string; removed: string },
): Promise<HubspotAccessHandle> {
  const broker: HubspotTokenBroker = hubspotTokenBroker({
    store: hubspotCredentialStore(options.vault),
    oauth: options.oauth ?? null,
    now: () => message.now.getTime(),
    signal: message.signal,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.oauthBaseUrl ? { baseUrl: options.oauthBaseUrl } : {}),
  });
  let access: Awaited<ReturnType<HubspotTokenBroker['access']>>;
  try {
    access = await broker.access(ref);
  } catch (error) {
    if (message.signal.aborted) throw error;
    throw accessErrorOf(error, copy.unreadable, copy.removed);
  }
  return {
    token: access.token,
    async failure(error) {
      if (
        access.renewable &&
        error instanceof IntegrationHttpError &&
        !(error instanceof HubspotAuthError) &&
        error.code === 'unauthorized'
      ) {
        try {
          await broker.access(ref, { rejected: access.token });
          return new ChannelError(HUBSPOT_CHANNEL_COPY.unavailable, { retryable: true });
        } catch (renewal) {
          return accessErrorOf(renewal, copy.unreadable, copy.removed);
        }
      }
      return channelErrorOf(error);
    },
  };
}

function channelErrorOf(error: unknown): ChannelError {
  if (error instanceof IntegrationHttpError) {
    switch (error.code) {
      case 'unauthorized':
        return new ChannelError(INTEGRATION_COPY.hubspot.tokenRefused, { retryable: false });
      case 'forbidden':
        return new ChannelError(
          INTEGRATION_COPY.hubspot.scopeMissing(error.missingScope ?? 'conversations.write'),
          { retryable: false },
        );
      case 'not_found':
        return new ChannelError(HUBSPOT_CHANNEL_COPY.threadGone, { retryable: false });
      case 'rejected':
        return new ChannelError(HUBSPOT_CHANNEL_COPY.refused, { retryable: false });
      default:
        return new ChannelError(HUBSPOT_CHANNEL_COPY.unavailable, { retryable: true });
    }
  }
  return new ChannelError(HUBSPOT_CHANNEL_COPY.unavailable, { retryable: true });
}

export function createHubspotAdapter(options: HubspotAdapterOptions): ChannelAdapter {
  const http = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  };
  return {
    channel: 'hubspot',
    async send(message) {
      const thread = hubspotThreadOf(message.to);
      if (!thread) throw new ChannelError(HUBSPOT_CHANNEL_COPY.notHubspot, { retryable: false });
      const { orgId, workspaceId } = message.tenant;
      const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR };

      // The connection that owns the conversation (D-124: the source of its first event), and the
      // message row for this key.
      const prepared = await withTenant(tenant, async (tx) => {
        const [first] = await tx
          .select({ source: schema.events.source })
          .from(schema.events)
          .where(
            and(
              eq(schema.events.workspaceId, workspaceId),
              sql`${schema.events.meta} ? 'conversationId'`,
              sql`${schema.events.meta}->>'conversationId' = ${message.to}`,
            ),
          )
          .orderBy(asc(schema.events.ts))
          .limit(1);
        const ownerId = first?.source.kind === 'channel' ? first.source.id : undefined;
        if (!ownerId?.startsWith('hsc_')) return null;
        const [connection] = await tx
          .select({
            id: hubspotConnections.id,
            portalId: hubspotConnections.portalId,
            replyAs: hubspotConnections.replyAsActor,
            status: hubspotConnections.status,
            channelAccounts: hubspotConnections.channelAccounts,
          })
          .from(hubspotConnections)
          .where(
            and(
              eq(hubspotConnections.id, ownerId as never),
              eq(hubspotConnections.workspaceId, workspaceId),
            ),
          );
        if (!connection || connection.portalId !== thread.portalId) return null;
        if (connection.status === 'paused') return { connection, row: null };

        await tx
          .insert(conversationMessages)
          .values({
            id: newId('msg'),
            orgId,
            workspaceId,
            conversationId: message.to,
            channel: 'hubspot',
            direction: 'outbound',
            body: message.text,
            runId: message.runId ?? null,
            nodeId: message.nodeId ?? null,
            turnId: message.turnId ?? null,
            idempotencyKey: message.idempotencyKey,
            test: message.test,
            sentAt: message.now.toISOString(),
          })
          .onConflictDoNothing({
            target: [conversationMessages.workspaceId, conversationMessages.idempotencyKey],
          });
        const [row] = await tx
          .select({
            id: conversationMessages.id,
            externalId: conversationMessages.externalId,
            sentAt: conversationMessages.sentAt,
            test: conversationMessages.test,
          })
          .from(conversationMessages)
          .where(
            and(
              eq(conversationMessages.workspaceId, workspaceId),
              eq(conversationMessages.idempotencyKey, message.idempotencyKey),
            ),
          );
        if (!row) throw new Error('The stored message could not be found.');
        return { connection, row };
      });

      if (!prepared) throw new ChannelError(HUBSPOT_CHANNEL_COPY.removed, { retryable: false });
      const { connection, row } = prepared;
      if (!row) throw new ChannelError(HUBSPOT_CHANNEL_COPY.paused, { retryable: false });
      if (row.externalId) return { messageId: row.id, duplicate: true };
      // D-32: a test run never reaches a real guest.
      if (row.test) return { messageId: row.id, duplicate: false };

      const access = await openHubspotAccess(
        options,
        { orgId, workspaceId, connectionId: connection.id },
        message,
        { unreadable: HUBSPOT_CHANNEL_COPY.unreadable, removed: HUBSPOT_CHANNEL_COPY.removed },
      );
      const { token } = access;

      const record = (externalId: string) =>
        withTenant(tenant, (tx) =>
          tx
            .update(conversationMessages)
            .set({ externalId })
            .where(eq(conversationMessages.id, row.id)),
        );

      try {
        const call = { ...http, signal: message.signal };
        const messages = await listThreadMessages(token, thread.threadId, call);
        const earlier = alreadySent(
          messages,
          connection.replyAs,
          message.text,
          new Date(row.sentAt),
        );
        if (earlier) {
          await record(earlier.id);
          return { messageId: row.id, duplicate: true };
        }
        const incoming = latestIncoming(messages);
        if (!incoming) {
          throw new ChannelError(HUBSPOT_CHANNEL_COPY.noGuestMessage, { retryable: false });
        }
        // D-240: SMS and WhatsApp carry plain text; an SMS reply has a hard length limit.
        const kinds = channelKindsOf(readHubspotChannelAccounts(connection.channelAccounts));
        const kind =
          (incoming.channelId ? kinds.get(incoming.channelId) : undefined) ??
          hubspotChannelKind(incoming.channelId);
        if (kind === 'sms' && message.text.length > SMS_MAX_CHARS) {
          throw new ChannelError(HUBSPOT_CHANNEL_COPY.smsTooLong, { retryable: false });
        }
        let sentId: string;
        try {
          sentId = await sendThreadMessage(
            token,
            thread.threadId,
            replyBody(incoming, message.text, connection.replyAs, {
              plainText: kind === 'sms' || kind === 'whatsapp',
            }),
            call,
          );
        } catch (error) {
          if (kind === 'whatsapp' && (error as { code?: string }).code === 'rejected') {
            throw new ChannelError(HUBSPOT_CHANNEL_COPY.whatsappRefused, { retryable: false });
          }
          throw error;
        }
        await record(sentId);
        return { messageId: row.id, duplicate: false };
      } catch (error) {
        if (error instanceof ChannelError) throw error;
        if (message.signal.aborted) throw error;
        throw await access.failure(error);
      }
    },
  };
}
