// WhatsApp, SMS and email message steps (D-237): delivered only through the workspace's HubSpot
// connection, as a reply in the guest's existing thread on that channel. HubSpot's API sends only
// into existing threads (it cannot start a conversation) and does not send WhatsApp messages from
// a connected WhatsApp Business account, so a step with no thread to answer, or one HubSpot
// refuses, fails with copy that says so rather than pretending delivery.
//
// The recipient is a HubSpot conversation ID (`hubspot-<portal>-<thread>`, from a guest message),
// an email address or a phone number; an address or number is matched to the CRM contact and then
// to the contact's thread on the step's channel (and channel account, when chosen) in the inboxes
// the connection answers, open threads first, latest first.
//
// D-241: a step's attachments are links to files in the HubSpot account, sent by URL as HubSpot's
// API asks; Weir never reads the files.
//
// Idempotency as D-106 and D-218: one `conversation_messages` row per workspace and side-effect
// key. The row is looked up first, so a repeated attempt answers the same thread and adopts a reply
// an interrupted attempt already posted instead of sending it twice. Test runs (D-32) resolve the
// connection, store the row and send nothing (HubSpot is not called).

import {
  conversationMessages,
  type HubspotConnectionId,
  hubspotConnections,
  newId,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import {
  alreadySent,
  channelKindsOf,
  findHubspotContactId,
  getHubspotThread,
  type HubspotOptions,
  latestIncoming,
  listContactThreads,
  listThreadMessages,
  phoneDigits,
  pickReplyThread,
  replyBody,
  sendThreadMessage,
} from '@weir/integrations';
import {
  type HubspotSendChannel,
  hubspotConversationId,
  hubspotInboxScope,
  hubspotSendAccounts,
  hubspotThreadOf,
  readHubspotChannelAccounts,
  SMS_MAX_CHARS,
} from '@weir/schemas';
import { and, asc, eq } from 'drizzle-orm';
import { type HubspotAdapterOptions, openHubspotAccess } from './hubspot';
import { CHANNEL_LABELS, type ChannelAdapter, ChannelError, type ChannelMessage } from './types';

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

const NOUNS: Readonly<Record<HubspotSendChannel, string>> = {
  whatsapp: 'WhatsApp messages',
  sms: 'SMS messages',
  email: 'emails',
};

export const HUBSPOT_SEND_COPY = {
  noConnection: (channel: HubspotSendChannel) =>
    `No active HubSpot connection can send ${NOUNS[channel]}, so the message was not sent. Connect HubSpot in Settings > Integrations.`,
  connectionGone:
    'The HubSpot connection chosen for this step no longer exists, so the message was not sent.',
  paused: (name: string) => `${name} is paused or needs attention, so the message was not sent.`,
  noChannel: (name: string, channel: HubspotSendChannel) =>
    `${name} cannot send ${NOUNS[channel]}, so the message was not sent.`,
  badRecipient:
    'The recipient must be an email address, a phone number or a HubSpot conversation ID.',
  otherAccount:
    'That conversation belongs to another HubSpot account, so the message was not sent.',
  noThread: (channel: HubspotSendChannel) =>
    `HubSpot only lets apps reply in a conversation the guest started, and this guest has no ${CHANNEL_LABELS[channel]} conversation HubSpot can answer, so the message was not sent.`,
  smsTooLong: `The message is longer than ${SMS_MAX_CHARS.toLocaleString('en-GB')} characters, the most HubSpot sends as one SMS reply, so it was not sent.`,
  whatsappRefused:
    'HubSpot does not let apps send WhatsApp messages through its API, so the message was not sent. Reply from the HubSpot inbox, or send an SMS or email instead.',
  unreadable: "The HubSpot token can't be opened. Paste it again in Settings > Integrations.",
} as const;

type Connection = {
  id: HubspotConnectionId;
  name: string;
  portalId: string;
  status: 'active' | 'paused' | 'failed';
  replyAs: string;
  inboxIds: string[];
  allInboxes: boolean;
  channelAccounts: unknown;
};

const connectionColumns = {
  id: hubspotConnections.id,
  name: hubspotConnections.name,
  portalId: hubspotConnections.portalId,
  status: hubspotConnections.status,
  replyAs: hubspotConnections.replyAsActor,
  inboxIds: hubspotConnections.inboxIds,
  allInboxes: hubspotConnections.allInboxes,
  channelAccounts: hubspotConnections.channelAccounts,
};

/** The channel IDs of `channel` among the connection's channel accounts. */
function channelIdsOf(connection: Connection, channel: HubspotSendChannel): Set<string> {
  const accounts = readHubspotChannelAccounts(connection.channelAccounts);
  const ids = new Set<string>();
  for (const [id, kind] of channelKindsOf(accounts)) if (kind === channel) ids.add(id);
  return ids;
}

const canSend = (connection: Connection, channel: HubspotSendChannel) =>
  hubspotSendAccounts(
    readHubspotChannelAccounts(connection.channelAccounts),
    hubspotInboxScope(connection),
    channel,
  ).length > 0;

/** The adapter for a WhatsApp, SMS or email message step (D-237). */
export function createHubspotSendAdapter(
  channel: HubspotSendChannel,
  options: HubspotAdapterOptions,
): ChannelAdapter {
  const http: HubspotOptions = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  };
  const plainText = channel !== 'email';

  /** The connection to send through: the chosen one, else the oldest active one with the channel. */
  async function connectionFor(tenant: TenantCtx, message: ChannelMessage): Promise<Connection> {
    const { workspaceId } = message.tenant;
    const rows = await withTenant(tenant, (tx) =>
      tx
        .select(connectionColumns)
        .from(hubspotConnections)
        .where(eq(hubspotConnections.workspaceId, workspaceId))
        .orderBy(asc(hubspotConnections.createdAt), asc(hubspotConnections.id)),
    );
    const chosenId = message.via?.connectionId;
    if (chosenId) {
      const chosen = rows.find((row) => row.id === chosenId);
      if (!chosen) throw new ChannelError(HUBSPOT_SEND_COPY.connectionGone, { retryable: false });
      if (chosen.status !== 'active') {
        throw new ChannelError(HUBSPOT_SEND_COPY.paused(chosen.name), { retryable: false });
      }
      if (!canSend(chosen, channel)) {
        throw new ChannelError(HUBSPOT_SEND_COPY.noChannel(chosen.name, channel), {
          retryable: false,
        });
      }
      return chosen;
    }
    const found = rows.find((row) => row.status === 'active' && canSend(row, channel));
    if (!found)
      throw new ChannelError(HUBSPOT_SEND_COPY.noConnection(channel), { retryable: false });
    return found;
  }

  /** The guest's thread on this channel, for a conversation ID, an email address or a number. */
  async function threadFor(
    token: string,
    connection: Connection,
    message: ChannelMessage,
    call: HubspotOptions,
  ): Promise<string> {
    const channelIds = channelIdsOf(connection, channel);
    const want = {
      channelIds,
      channelAccountId: message.via?.channelAccountId,
      inboxes: hubspotInboxScope(connection),
    };
    const named = hubspotThreadOf(message.to);
    if (named) {
      if (named.portalId !== connection.portalId) {
        throw new ChannelError(HUBSPOT_SEND_COPY.otherAccount, { retryable: false });
      }
      const thread = await getHubspotThread(token, named.threadId, call);
      if (!thread)
        throw new ChannelError(HUBSPOT_SEND_COPY.noThread(channel), { retryable: false });
      return thread.id;
    }
    const to = message.to.trim();
    const by = to.includes('@') ? { email: to } : phoneDigits(to) ? { phone: to } : null;
    if (!by) throw new ChannelError(HUBSPOT_SEND_COPY.badRecipient, { retryable: false });
    const contactId = await findHubspotContactId(token, by, call);
    const thread = contactId
      ? pickReplyThread(await listContactThreads(token, contactId, call), want)
      : null;
    if (!thread) throw new ChannelError(HUBSPOT_SEND_COPY.noThread(channel), { retryable: false });
    return thread.id;
  }

  return {
    channel,
    async send(message) {
      if (channel === 'sms' && message.text.length > SMS_MAX_CHARS) {
        throw new ChannelError(HUBSPOT_SEND_COPY.smsTooLong, { retryable: false });
      }
      const { orgId, workspaceId } = message.tenant;
      const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR };
      const findRow = () =>
        withTenant(tenant, (tx) =>
          tx
            .select({
              id: conversationMessages.id,
              conversationId: conversationMessages.conversationId,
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
            )
            .then((rows) => rows[0]),
        );

      // Look before sending: an earlier attempt of this key already chose the thread.
      const earlier = await findRow();
      if (earlier?.externalId) return { messageId: earlier.id, duplicate: true };
      if (earlier?.test) return { messageId: earlier.id, duplicate: true };

      const connection = await connectionFor(tenant, message);
      const store = (conversationId: string) =>
        withTenant(tenant, async (tx) => {
          await tx
            .insert(conversationMessages)
            .values({
              id: newId('msg'),
              orgId,
              workspaceId,
              conversationId,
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
        });

      // D-32: a test run never reaches a real guest, and does not read HubSpot either.
      if (message.test) {
        const named = hubspotThreadOf(message.to);
        await store(named ? message.to : `hubspot-${connection.portalId}-test`);
        const row = await findRow();
        if (!row) throw new Error('The stored message could not be found.');
        return { messageId: row.id, duplicate: false };
      }

      const access = await openHubspotAccess(
        options,
        { orgId, workspaceId, connectionId: connection.id },
        message,
        { unreadable: HUBSPOT_SEND_COPY.unreadable, removed: HUBSPOT_SEND_COPY.connectionGone },
      );
      const { token } = access;

      const call = { ...http, signal: message.signal };
      try {
        const earlierThread = earlier ? hubspotThreadOf(earlier.conversationId) : null;
        const threadId =
          earlierThread?.portalId === connection.portalId
            ? earlierThread.threadId
            : await threadFor(token, connection, message, call);
        // The guest's latest message on this channel (and account) is what the reply answers; a
        // thread without one fails before anything is stored, so no row claims a message that was
        // never sent.
        const messages = await listThreadMessages(token, threadId, call);
        const chosenAccount = message.via?.channelAccountId;
        const incoming = latestIncoming(
          chosenAccount ? messages.filter((m) => m.channelAccountId === chosenAccount) : messages,
          channelIdsOf(connection, channel),
        );
        if (!incoming) {
          throw new ChannelError(HUBSPOT_SEND_COPY.noThread(channel), { retryable: false });
        }
        await store(hubspotConversationId(connection.portalId, threadId));
        const row = await findRow();
        if (!row) throw new Error('The stored message could not be found.');
        if (row.externalId) return { messageId: row.id, duplicate: true };
        const record = (externalId: string) =>
          withTenant(tenant, (tx) =>
            tx
              .update(conversationMessages)
              .set({ externalId })
              .where(eq(conversationMessages.id, row.id)),
          );

        // An earlier attempt of this key may have posted before it could record HubSpot's ID.
        const posted = alreadySent(
          messages,
          connection.replyAs,
          message.text,
          new Date(row.sentAt),
        );
        if (posted) {
          await record(posted.id);
          return { messageId: row.id, duplicate: true };
        }
        let sentId: string;
        try {
          sentId = await sendThreadMessage(
            token,
            threadId,
            replyBody(incoming, message.text, connection.replyAs, {
              plainText,
              ...(message.attachments ? { attachments: message.attachments } : {}),
            }),
            call,
          );
        } catch (error) {
          if (channel === 'whatsapp' && (error as { code?: string }).code === 'rejected') {
            throw new ChannelError(HUBSPOT_SEND_COPY.whatsappRefused, { retryable: false });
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
