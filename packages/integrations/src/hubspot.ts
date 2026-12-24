// HubSpot client (D-218): the account a private app token belongs to, its users and inboxes, the
// conversation threads and messages that changed, new tickets, and sending a reply into a thread.
// D-237 adds the account's channels and channel accounts and finding a guest's thread by contact;
// D-239 reads the attachments of a message (metadata only). Pure mapping helpers (which messages
// are new, what a guest message says, how a reply is addressed) are exported for the poller and
// the channel adapters, and tested without a network.

import {
  type GuestAttachment,
  HUBSPOT_CHANNEL_KINDS,
  type HubspotChannelAccount,
  type HubspotChannelKind,
  type HubspotInboxScope,
  hubspotReadsInbox,
  hubspotReadsNoInbox,
  INTEGRATION_LIMITS,
  stripEmailBanners as sharedStripEmailBanners,
} from '@weir/schemas';
import { type CallOptions, callJson } from './http';

export const HUBSPOT_API = 'https://api.hubapi.com';

export interface HubspotOptions extends CallOptions {
  /** Tests only. */
  baseUrl?: string;
}

const LABEL = 'HubSpot';

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;
const idStr = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' && /^\d{1,30}$/.test(value)
      ? value
      : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function get(token: string, path: string, options: HubspotOptions): Promise<unknown> {
  return callJson(
    {
      method: 'GET',
      url: `${options.baseUrl ?? HUBSPOT_API}${path}`,
      headers: { authorization: `Bearer ${token}` },
    },
    LABEL,
    options,
  );
}

function post(token: string, path: string, body: unknown, options: HubspotOptions) {
  return callJson(
    {
      method: 'POST',
      url: `${options.baseUrl ?? HUBSPOT_API}${path}`,
      headers: { authorization: `Bearer ${token}` },
      body,
    },
    LABEL,
    options,
  );
}

/** Next page cursor of a HubSpot list answer. */
const nextAfter = (body: unknown): string | null =>
  str(obj(obj(obj(body).paging).next).after) ?? null;

// ---------------------------------------------------------------------------------------------
// Account, users and inboxes

export interface HubspotAccount {
  portalId: string;
  uiDomain: string;
}

/** The account the token belongs to. */
export async function getHubspotAccount(
  token: string,
  options: HubspotOptions = {},
): Promise<HubspotAccount> {
  const body = obj(await get(token, '/account-info/v3/details', options));
  const portalId = idStr(body.portalId);
  if (!portalId) throw new Error('HubSpot did not say which account the token belongs to.');
  const domain = str(body.uiDomain)?.toLowerCase();
  return {
    portalId,
    uiDomain: domain && /^[a-z0-9.-]{3,100}$/.test(domain) ? domain : 'app.hubspot.com',
  };
}

export interface HubspotUser {
  actorId: string;
  name: string;
  email: string | null;
}

/** The account's active users (CRM owners with a user ID), by name. */
export async function listHubspotUsers(
  token: string,
  options: HubspotOptions = {},
): Promise<HubspotUser[]> {
  const users: HubspotUser[] = [];
  let after: string | null = null;
  for (let page = 0; page < 10; page += 1) {
    const query = new URLSearchParams({ limit: '100', archived: 'false' });
    if (after) query.set('after', after);
    const body = await get(token, `/crm/v3/owners?${query}`, options);
    for (const row of list(obj(body).results)) {
      const owner = obj(row);
      const userId = idStr(owner.userId);
      if (!userId) continue;
      const email = str(owner.email);
      const name =
        [str(owner.firstName), str(owner.lastName)].filter(Boolean).join(' ') ||
        email ||
        `User ${userId}`;
      users.push({ actorId: `A-${userId}`, name: name.slice(0, 200), email });
    }
    after = nextAfter(body);
    if (!after) break;
  }
  return users.sort((a, b) => a.name.localeCompare(b.name));
}

export interface HubspotInbox {
  id: string;
  name: string;
}

/** The account's conversation inboxes, by name. */
export async function listHubspotInboxes(
  token: string,
  options: HubspotOptions = {},
): Promise<HubspotInbox[]> {
  const inboxes: HubspotInbox[] = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (after) query.set('after', after);
    const body = await get(token, `/conversations/v3/conversations/inboxes?${query}`, options);
    for (const row of list(obj(body).results)) {
      const inbox = obj(row);
      const id = idStr(inbox.id);
      if (id) inboxes.push({ id, name: (str(inbox.name) ?? `Inbox ${id}`).slice(0, 200) });
    }
    after = nextAfter(body);
    if (!after) break;
  }
  return inboxes.sort((a, b) => a.name.localeCompare(b.name));
}

/** The account's conversation channels by ID, with HubSpot's names (D-237). */
export async function listHubspotChannels(
  token: string,
  options: HubspotOptions = {},
): Promise<Map<string, string>> {
  const channels = new Map<string, string>();
  let after: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (after) query.set('after', after);
    const body = await get(token, `/conversations/v3/conversations/channels?${query}`, options);
    for (const row of list(obj(body).results)) {
      const channel = obj(row);
      const id = idStr(channel.id);
      if (id) channels.set(id, (str(channel.name) ?? '').slice(0, 100));
    }
    after = nextAfter(body);
    if (!after) break;
  }
  return channels;
}

/**
 * The account's channel accounts (one per connected email address, WhatsApp number, SMS number or
 * chat), archived ones left out, each with its channel kind (D-237).
 */
export async function listHubspotChannelAccounts(
  token: string,
  options: HubspotOptions = {},
): Promise<HubspotChannelAccount[]> {
  const channels = await listHubspotChannels(token, options);
  const accounts: HubspotChannelAccount[] = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (after) query.set('after', after);
    const body = await get(
      token,
      `/conversations/v3/conversations/channel-accounts?${query}`,
      options,
    );
    for (const row of list(obj(body).results)) {
      const account = obj(row);
      const id = idStr(account.id);
      const channelId = idStr(account.channelId);
      if (!id || !channelId || account.archived === true) continue;
      const kind = hubspotChannelKind(channelId, channels.get(channelId));
      accounts.push({
        id,
        channelId,
        kind: (HUBSPOT_CHANNEL_KINDS as readonly string[]).includes(kind) ? kind : 'other',
        name: (str(account.name) ?? `Account ${id}`).slice(0, 200),
        inboxId: idStr(account.inboxId),
        active: account.active !== false,
      });
    }
    after = nextAfter(body);
    if (!after) break;
  }
  return accounts.slice(0, INTEGRATION_LIMITS.channelAccountsMax);
}

// ---------------------------------------------------------------------------------------------
// Threads and messages

export interface HubspotThread {
  id: string;
  inboxId: string | null;
  latestMessageTimestamp: string | null;
  associatedContactId: string | null;
  /** The channel and channel account the thread started on (D-237). */
  originalChannelId: string | null;
  originalChannelAccountId: string | null;
  /** `OPEN` or `CLOSED`. */
  status: string | null;
}

export function parseHubspotThread(value: unknown): HubspotThread | null {
  const thread = obj(value);
  const id = idStr(thread.id);
  if (!id) return null;
  return {
    id,
    inboxId: idStr(thread.inboxId),
    latestMessageTimestamp: str(thread.latestMessageTimestamp),
    associatedContactId: idStr(thread.associatedContactId),
    originalChannelId: idStr(thread.originalChannelId),
    originalChannelAccountId: idStr(thread.originalChannelAccountId),
    status: str(thread.status),
  };
}

/**
 * Threads whose latest message is after `after`, oldest first, in pages of 50 (at most
 * `maxPages`), in the inboxes of `inboxes` (D-356: none when it lists none; HubSpot is not asked).
 */
export async function listChangedThreads(
  token: string,
  input: { after: Date; inboxes: HubspotInboxScope; maxPages?: number },
  options: HubspotOptions = {},
): Promise<HubspotThread[]> {
  const threads: HubspotThread[] = [];
  if (hubspotReadsNoInbox(input.inboxes)) return threads;
  const inboxIds = input.inboxes === 'all' ? [] : input.inboxes;
  let cursor: string | null = null;
  for (let page = 0; page < (input.maxPages ?? 10); page += 1) {
    const query = new URLSearchParams({
      sort: 'latestMessageTimestamp',
      latestMessageTimestampAfter: input.after.toISOString(),
      limit: '50',
    });
    for (const inboxId of inboxIds) query.append('inboxId', inboxId);
    if (cursor) query.set('after', cursor);
    const body = await get(token, `/conversations/v3/conversations/threads?${query}`, options);
    for (const row of list(obj(body).results)) {
      const thread = parseHubspotThread(row);
      if (thread) threads.push(thread);
    }
    cursor = nextAfter(body);
    if (!cursor) break;
  }
  return threads;
}

/** One thread; null when HubSpot no longer has it. */
export async function getHubspotThread(
  token: string,
  threadId: string,
  options: HubspotOptions = {},
): Promise<HubspotThread | null> {
  try {
    return parseHubspotThread(
      await get(
        token,
        `/conversations/v3/conversations/threads/${encodeURIComponent(threadId)}`,
        options,
      ),
    );
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return null;
    throw error;
  }
}

/** A contact's threads (open, then closed), at most two pages of 50 each (D-237). */
export async function listContactThreads(
  token: string,
  contactId: string,
  options: HubspotOptions = {},
): Promise<HubspotThread[]> {
  const threads: HubspotThread[] = [];
  for (const status of ['OPEN', 'CLOSED']) {
    let cursor: string | null = null;
    for (let page = 0; page < 2; page += 1) {
      const query = new URLSearchParams({
        associatedContactId: contactId,
        threadStatus: status,
        limit: '50',
      });
      if (cursor) query.set('after', cursor);
      const body = await get(token, `/conversations/v3/conversations/threads?${query}`, options);
      for (const row of list(obj(body).results)) {
        const thread = parseHubspotThread(row);
        if (thread) threads.push(thread);
      }
      cursor = nextAfter(body);
      if (!cursor) break;
    }
  }
  return threads;
}

/**
 * D-320: the conversation threads a ticket is associated with (one page of 50), newest message
 * first. HubSpot links a help desk ticket to the thread it came from.
 */
export async function listTicketThreads(
  token: string,
  ticketId: string,
  options: HubspotOptions = {},
): Promise<HubspotThread[]> {
  const query = new URLSearchParams({ associatedTicketId: ticketId, limit: '50' });
  const body = await get(token, `/conversations/v3/conversations/threads?${query}`, options);
  const threads = list(obj(body).results).flatMap((row) => {
    const thread = parseHubspotThread(row);
    return thread ? [thread] : [];
  });
  const time = (t: HubspotThread) => Date.parse(t.latestMessageTimestamp ?? '') || 0;
  return threads.sort((a, b) => time(b) - time(a));
}

/**
 * The thread to reply in (D-237): the guest's thread on one of `channelIds` (and on the channel
 * account, when one is chosen) in the inboxes the connection reads, open before closed, latest message first.
 */
export function pickReplyThread(
  threads: readonly HubspotThread[],
  want: {
    channelIds: ReadonlySet<string>;
    channelAccountId?: string | undefined;
    /** D-356: the inboxes the connection reads. */
    inboxes: HubspotInboxScope;
  },
): HubspotThread | null {
  const time = (t: HubspotThread) => Date.parse(t.latestMessageTimestamp ?? '') || 0;
  const matching = threads.filter(
    (t) =>
      t.originalChannelId !== null &&
      want.channelIds.has(t.originalChannelId) &&
      (!want.channelAccountId || t.originalChannelAccountId === want.channelAccountId) &&
      hubspotReadsInbox(want.inboxes, t.inboxId),
  );
  matching.sort(
    (a, b) => Number(b.status === 'OPEN') - Number(a.status === 'OPEN') || time(b) - time(a),
  );
  return matching[0] ?? null;
}

interface HubspotDeliveryIdentifier {
  type: string;
  value: string;
}

interface HubspotActorRef {
  actorId: string;
  name: string | null;
  deliveryIdentifier: HubspotDeliveryIdentifier | null;
}

export interface HubspotMessage {
  id: string;
  type: string;
  direction: string | null;
  createdAt: string;
  createdBy: string | null;
  text: string | null;
  richText: string | null;
  subject: string | null;
  channelId: string | null;
  channelAccountId: string | null;
  senders: HubspotActorRef[];
  archived: boolean;
  /** Files the message carries, metadata only (D-239). */
  attachments: GuestAttachment[];
  /**
   * D-320: HubSpot cuts an email's `text` to its newest reply (`TRUNCATED_TO_MOST_RECENT_REPLY`)
   * or to a length (`TRUNCATED`); the whole email is at the original-content endpoint.
   */
  truncationStatus: string | null;
}

const ATTACHMENT_NAMES: Readonly<Record<string, string>> = {
  image: 'Image',
  audio: 'Audio',
  voice_recording: 'Voice message',
  sticker: 'Sticker',
  video: 'Video',
};

const httpsUrl = (value: unknown): string | null => {
  const text = str(value);
  if (!text || text.length > 2000) return null;
  try {
    return new URL(text).protocol === 'https:' ? text : null;
  } catch {
    return null;
  }
};

const positiveInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * The file attachments of a message as metadata: name, type, size, HubSpot's file ID and link
 * (D-239). Quick replies, locations and anything without a name, ID or link are left out; the file
 * itself is never read.
 */
export function parseHubspotAttachments(value: unknown): GuestAttachment[] {
  return list(value)
    .flatMap((row): GuestAttachment[] => {
      const attachment = obj(row);
      const kind = str(attachment.type)?.toUpperCase() ?? 'FILE';
      if (kind !== 'FILE') return [];
      const fileId = idStr(attachment.fileId) ?? httpsUrl(attachment.fileId);
      const url = httpsUrl(attachment.url);
      const usage = str(attachment.fileUsageType)?.toLowerCase() ?? null;
      const mime =
        str(attachment.mimeType) ?? str(attachment.contentType) ?? str(attachment.fileType);
      const name =
        str(attachment.name) ??
        str(attachment.fileName) ??
        str(attachment.filename) ??
        (usage ? ATTACHMENT_NAMES[usage] : undefined) ??
        null;
      if (!fileId && !url && !name) return [];
      const size = positiveInt(attachment.size) ?? positiveInt(attachment.fileSize);
      return [
        {
          name: (name ?? 'File').slice(0, 200),
          type: (mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime)
            ? mime.toLowerCase()
            : usage && usage !== 'standard'
              ? usage
              : 'file'
          ).slice(0, 100),
          ...(size !== null ? { size } : {}),
          ...(fileId ? { fileId: fileId.slice(0, 2000) } : {}),
          ...(url ? { url } : {}),
        },
      ];
    })
    .slice(0, INTEGRATION_LIMITS.attachmentsMax);
}

function actorRefs(value: unknown): HubspotActorRef[] {
  return list(value).flatMap((row) => {
    const actor = obj(row);
    const actorId = str(actor.actorId);
    if (!actorId) return [];
    const delivery = obj(actor.deliveryIdentifier);
    const type = str(delivery.type);
    const deliveryValue = str(delivery.value);
    return [
      {
        actorId: actorId.slice(0, 200),
        name: str(actor.name)?.slice(0, 200) ?? null,
        deliveryIdentifier:
          type && deliveryValue ? { type, value: deliveryValue.slice(0, 300) } : null,
      },
    ];
  });
}

export function parseHubspotMessage(value: unknown): HubspotMessage | null {
  const message = obj(value);
  const id = str(message.id);
  const createdAt = str(message.createdAt);
  const type = str(message.type);
  if (!id || !createdAt || !type || Number.isNaN(Date.parse(createdAt))) return null;
  return {
    id: id.slice(0, 100),
    type,
    direction: str(message.direction),
    createdAt,
    createdBy: str(message.createdBy),
    text: str(message.text),
    richText: str(message.richText),
    subject: str(message.subject),
    channelId: idStr(message.channelId),
    channelAccountId: idStr(message.channelAccountId),
    senders: actorRefs(message.senders),
    archived: message.archived === true,
    attachments: parseHubspotAttachments(message.attachments),
    truncationStatus: str(message.truncationStatus),
  };
}

/** True when HubSpot gave only part of the message (see `getOriginalMessageText`). */
export const isTruncatedMessage = (message: Pick<HubspotMessage, 'truncationStatus'>): boolean =>
  message.truncationStatus !== null && message.truncationStatus !== 'NOT_TRUNCATED';

/**
 * D-320: a message's whole text (an email with its quoted history), or null when HubSpot has no
 * original content for it. Plain text when HubSpot gives it, else the rich text as plain text.
 */
export async function getOriginalMessageText(
  token: string,
  threadId: string,
  messageId: string,
  options: HubspotOptions = {},
): Promise<string | null> {
  try {
    const body = obj(
      await get(
        token,
        `/conversations/v3/conversations/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/original-content`,
        options,
      ),
    );
    const text =
      str(body.text) ?? (str(body.richText) ? htmlToText(str(body.richText) ?? '') : null);
    return text?.trim() ? text : null;
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return null;
    throw error;
  }
}

/**
 * Removes mail-client banners that are not the guest's words, such as Outlook's "You don't often
 * get email from … Learn why this is important<…>" line. D-321: shared with the agent's knowledge
 * query, so it lives in @weir/schemas.
 */
export const stripEmailBanners = sharedStripEmailBanners;

/** Every message of a thread (at most `maxPages` pages of 100), oldest first. */
export async function listThreadMessages(
  token: string,
  threadId: string,
  options: HubspotOptions & { maxPages?: number } = {},
): Promise<HubspotMessage[]> {
  const messages: HubspotMessage[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < (options.maxPages ?? 5); page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (cursor) query.set('after', cursor);
    const body = await get(
      token,
      `/conversations/v3/conversations/threads/${encodeURIComponent(threadId)}/messages?${query}`,
      options,
    );
    for (const row of list(obj(body).results)) {
      const message = parseHubspotMessage(row);
      if (message) messages.push(message);
    }
    cursor = nextAfter(body);
    if (!cursor) break;
  }
  return messages.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** Guest messages of a thread written after `after`, oldest first. */
export function incomingMessagesAfter(
  messages: readonly HubspotMessage[],
  after: Date,
): HubspotMessage[] {
  return messages
    .filter(
      (m) =>
        m.type === 'MESSAGE' &&
        m.direction === 'INCOMING' &&
        !m.archived &&
        Date.parse(m.createdAt) > after.getTime(),
    )
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** True when a HubSpot user other than `replyAs` sent a message in the thread (D-218 hand-off). */
export function personReplied(messages: readonly HubspotMessage[], replyAs: string): boolean {
  return messages.some(
    (m) =>
      m.type === 'MESSAGE' &&
      m.direction === 'OUTGOING' &&
      m.createdBy?.startsWith('A-') === true &&
      m.createdBy !== replyAs,
  );
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
};

/** Plain text of rich text: line breaks kept, tags dropped, common entities decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_m, name: string) => ENTITIES[name] ?? '')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * What the guest wrote: the plain text, or the rich text without markup; email quotes of earlier
 * messages are not removed (HubSpot already separates replies into messages). Null when empty.
 */
export function guestText(message: HubspotMessage): string | null {
  const raw = message.text ?? (message.richText ? htmlToText(message.richText) : '');
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return null;
  const max = INTEGRATION_LIMITS.messageMax;
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Channel IDs HubSpot documents or uses for its own channels. */
const KNOWN_CHANNELS: Readonly<Record<string, HubspotChannelKind>> = {
  '1000': 'chat',
  '1001': 'messenger',
  '1002': 'email',
  '1003': 'form',
  '1007': 'whatsapp',
};

/**
 * Which of Weir's channel kinds a HubSpot channel is (D-237): by its name from the channels list
 * when known (`EMAIL`, `WHATSAPP`, `SMS`, `LIVE_CHAT`...), else by HubSpot's well-known IDs.
 */
export function hubspotChannelKind(
  channelId: string | null,
  channelName?: string | null,
): HubspotChannelKind {
  const name = (channelName ?? '').toUpperCase();
  if (/WHATS\s?APP/.test(name)) return 'whatsapp';
  if (/(^|[^A-Z])SMS([^A-Z]|$)|TEXT_MESSAGE/.test(name)) return 'sms';
  if (/EMAIL/.test(name)) return 'email';
  if (/MESSENGER/.test(name)) return 'messenger';
  if (/FORM/.test(name)) return 'form';
  if (/CHAT/.test(name)) return 'chat';
  return (channelId ? KNOWN_CHANNELS[channelId] : undefined) ?? 'other';
}

const KIND_LABELS: Readonly<Record<HubspotChannelKind, string>> = {
  chat: 'HubSpot chat',
  messenger: 'HubSpot Messenger',
  email: 'HubSpot email',
  form: 'HubSpot form',
  whatsapp: 'HubSpot WhatsApp',
  sms: 'HubSpot SMS',
  other: 'HubSpot',
};

/**
 * A HubSpot channel as the guest-message `channel` label. `kinds` are the connection's channels
 * as last read (D-237), so a channel without a well-known ID, such as SMS, is still named.
 */
export function hubspotChannelLabel(
  channelId: string | null,
  kinds?: ReadonlyMap<string, HubspotChannelKind>,
): string {
  const kind = (channelId ? kinds?.get(channelId) : undefined) ?? hubspotChannelKind(channelId);
  return KIND_LABELS[kind];
}

/** Channel IDs to channel kinds, from a connection's channel accounts. */
export function channelKindsOf(
  accounts: readonly HubspotChannelAccount[],
): Map<string, HubspotChannelKind> {
  return new Map(accounts.map((account) => [account.channelId, account.kind]));
}

/** The guest's name, email and phone as the message's sender gives them. */
export function senderOf(message: HubspotMessage): {
  name: string | null;
  email: string | null;
  phone: string | null;
} {
  const sender = message.senders[0];
  const identifier = sender?.deliveryIdentifier;
  return {
    name: sender?.name ?? null,
    email: identifier?.type === 'HS_EMAIL_ADDRESS' ? identifier.value : null,
    phone: identifier?.type === 'HS_PHONE_NUMBER' ? identifier.value : null,
  };
}

export interface HubspotContact {
  name: string | null;
  email: string | null;
  phone: string | null;
}

/** A CRM contact's name, email and phone; null when it does not exist. */
export async function getHubspotContact(
  token: string,
  contactId: string,
  options: HubspotOptions = {},
): Promise<HubspotContact | null> {
  try {
    const body = obj(
      await get(
        token,
        `/crm/v3/objects/contacts/${encodeURIComponent(contactId)}?properties=firstname,lastname,email,phone`,
        options,
      ),
    );
    const props = obj(body.properties);
    const name = [str(props.firstname), str(props.lastname)].filter(Boolean).join(' ');
    return {
      name: name ? name.slice(0, 100) : null,
      email: str(props.email)?.slice(0, 200) ?? null,
      phone: str(props.phone)?.slice(0, 40) ?? null,
    };
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return null;
    throw error;
  }
}

/** `+` and the digits of a phone number, or null when it has too few or too many digits. */
export function phoneDigits(value: string): string | null {
  const digits = value.replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return value.trim().startsWith('+') || value.trim().startsWith('00')
    ? `+${digits.replace(/^00/, '')}`
    : digits;
}

/**
 * The CRM contact with this email address or phone number (D-237), or null. A phone number is
 * matched against the phone, mobile and WhatsApp number properties, as written and as digits.
 */
export async function findHubspotContactId(
  token: string,
  by: { email: string } | { phone: string },
  options: HubspotOptions = {},
): Promise<string | null> {
  const groups: { filters: { propertyName: string; operator: 'EQ'; value: string }[] }[] = [];
  if ('email' in by) {
    groups.push({
      filters: [{ propertyName: 'email', operator: 'EQ', value: by.email.trim().toLowerCase() }],
    });
  } else {
    // HubSpot allows five filter groups (ORed): three for the number as written, two for its digits.
    const written = by.phone.trim();
    const digits = phoneDigits(written);
    for (const propertyName of ['phone', 'mobilephone', 'hs_whatsapp_phone_number']) {
      groups.push({ filters: [{ propertyName, operator: 'EQ', value: written }] });
    }
    if (digits && digits !== written) {
      for (const propertyName of ['phone', 'mobilephone']) {
        groups.push({ filters: [{ propertyName, operator: 'EQ', value: digits }] });
      }
    }
  }
  const body = await post(
    token,
    '/crm/v3/objects/contacts/search',
    {
      filterGroups: groups,
      properties: ['email'],
      sorts: [{ propertyName: 'lastmodifieddate', direction: 'DESCENDING' }],
      limit: 1,
    },
    options,
  );
  const [first] = list(obj(body).results);
  return idStr(obj(first).id);
}

// ---------------------------------------------------------------------------------------------
// Replies

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The body that sends `text` into a thread as `replyAs`, answering `incoming` (its channel,
 * channel account and senders). Email replies keep the subject.
 */
export function replyBody(
  incoming: HubspotMessage,
  text: string,
  replyAs: string,
  /**
   * SMS and WhatsApp carry plain text only (D-240). `attachments` are links to files in the HubSpot
   * account, which HubSpot attaches by URL (D-241).
   */
  options: { plainText?: boolean; attachments?: readonly string[] } = {},
): Record<string, unknown> {
  const subject = incoming.subject
    ? incoming.subject.toLowerCase().startsWith('re:')
      ? incoming.subject
      : `Re: ${incoming.subject}`
    : null;
  return {
    type: 'MESSAGE',
    text,
    ...(options.plainText
      ? {}
      : { richText: `<div>${escapeHtml(text).replace(/\n/g, '<br>')}</div>` }),
    senderActorId: replyAs,
    channelId: incoming.channelId,
    channelAccountId: incoming.channelAccountId,
    recipients: incoming.senders.map((sender) => ({
      actorId: sender.actorId,
      ...(sender.name ? { name: sender.name } : {}),
      recipientField: 'TO',
      ...(sender.deliveryIdentifier ? { deliveryIdentifiers: [sender.deliveryIdentifier] } : {}),
    })),
    ...(subject ? { subject: subject.slice(0, 200) } : {}),
    ...(options.attachments && options.attachments.length > 0
      ? { attachments: options.attachments.map((url) => ({ type: 'FILE', fileId: url })) }
      : {}),
  };
}

/** Sends a message into a thread; returns HubSpot's message ID. */
export async function sendThreadMessage(
  token: string,
  threadId: string,
  body: Record<string, unknown>,
  options: HubspotOptions = {},
): Promise<string> {
  const answer = obj(
    await post(
      token,
      `/conversations/v3/conversations/threads/${encodeURIComponent(threadId)}/messages`,
      body,
      options,
    ),
  );
  const id = str(answer.id);
  if (!id) throw new Error('HubSpot did not return the ID of the sent message.');
  return id.slice(0, 100);
}

/**
 * The latest guest message of a thread, which a reply answers; null when there is none. With
 * `channelIds`, only a message on one of those channels (D-237: a WhatsApp step answers the
 * thread's WhatsApp message).
 */
export function latestIncoming(
  messages: readonly HubspotMessage[],
  channelIds?: ReadonlySet<string>,
): HubspotMessage | null {
  const incoming = messages.filter(
    (m) =>
      m.type === 'MESSAGE' &&
      m.direction === 'INCOMING' &&
      (!channelIds || (m.channelId !== null && channelIds.has(m.channelId))),
  );
  return incoming.at(-1) ?? null;
}

/**
 * A reply this sender already posted with exactly `text` at or after `since`, so a retried
 * delivery that crashed after posting adopts it instead of posting twice (D-218).
 */
export function alreadySent(
  messages: readonly HubspotMessage[],
  replyAs: string,
  text: string,
  since: Date,
): HubspotMessage | null {
  return (
    messages.find(
      (m) =>
        m.type === 'MESSAGE' &&
        m.direction === 'OUTGOING' &&
        m.createdBy === replyAs &&
        (m.text ?? '').trim() === text.trim() &&
        Date.parse(m.createdAt) >= since.getTime() - 5_000,
    ) ?? null
  );
}

// ---------------------------------------------------------------------------------------------
// Tickets

export interface HubspotTicket {
  id: string;
  createdAt: string;
  subject: string;
  description: string | null;
  priority: string | null;
  stage: string | null;
}

/** Tickets created after `after`, oldest first (at most 100 per call). */
export async function listNewTickets(
  token: string,
  after: Date,
  options: HubspotOptions = {},
): Promise<HubspotTicket[]> {
  const body = await post(
    token,
    '/crm/v3/objects/tickets/search',
    {
      filterGroups: [
        {
          filters: [{ propertyName: 'createdate', operator: 'GT', value: String(after.getTime()) }],
        },
      ],
      sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }],
      properties: ['subject', 'content', 'hs_ticket_priority', 'hs_pipeline_stage', 'createdate'],
      limit: 100,
    },
    options,
  );
  return list(obj(body).results).flatMap((row) => {
    const ticket = ticketOf(row);
    return ticket ? [ticket] : [];
  });
}

function ticketOf(row: unknown): HubspotTicket | null {
  const ticket = obj(row);
  const id = idStr(ticket.id);
  const props = obj(ticket.properties);
  const createdAt = str(props.createdate) ?? str(ticket.createdAt);
  if (!id || !createdAt || Number.isNaN(Date.parse(createdAt))) return null;
  const max = INTEGRATION_LIMITS.messageMax;
  const content = str(props.content)?.trim() ?? null;
  return {
    id,
    createdAt,
    subject: (str(props.subject) ?? `Ticket ${id}`).slice(0, 300),
    description: content ? content.slice(0, max) : null,
    priority: str(props.hs_ticket_priority)?.slice(0, 40) ?? null,
    stage: str(props.hs_pipeline_stage)?.slice(0, 60) ?? null,
  };
}

/** One ticket (a webhook named it, D-238); null when HubSpot no longer has it. */
export async function getHubspotTicket(
  token: string,
  ticketId: string,
  options: HubspotOptions = {},
): Promise<HubspotTicket | null> {
  let body: unknown;
  try {
    body = await get(
      token,
      `/crm/v3/objects/tickets/${encodeURIComponent(ticketId)}?properties=subject,content,hs_ticket_priority,hs_pipeline_stage,createdate`,
      options,
    );
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return null;
    throw error;
  }
  return ticketOf(body);
}

/** Links back to HubSpot. */
export const hubspotLinks = {
  thread: (uiDomain: string, portalId: string, threadId: string) =>
    `https://${uiDomain}/live-messages/${portalId}/inbox/${threadId}`,
  ticket: (uiDomain: string, portalId: string, ticketId: string) =>
    `https://${uiDomain}/contacts/${portalId}/record/0-5/${ticketId}`,
};
