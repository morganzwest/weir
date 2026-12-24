// D-237 channels and channel accounts, finding a guest's thread; D-239 attachments; D-240 plain
// text replies on SMS and WhatsApp. HubSpot is a fake behind an injected fetch.

import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import {
  findHubspotContactId,
  getHubspotThread,
  getHubspotTicket,
  type HubspotMessage,
  type HubspotThread,
  hubspotChannelKind,
  hubspotChannelLabel,
  latestIncoming,
  listContactThreads,
  listHubspotChannelAccounts,
  parseHubspotAttachments,
  parseHubspotMessage,
  phoneDigits,
  pickReplyThread,
  replyBody,
} from './hubspot';

function fakeFetch(routes: Record<string, (url: URL, body: unknown) => [number, unknown]>) {
  const calls: { method: string; url: URL; body: unknown }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? 'GET', url, body });
    const route = routes[`${init.method} ${url.pathname}`];
    if (!route) return new Response('{}', { status: 404 });
    const [status, answer] = route(url, body);
    return new Response(JSON.stringify(answer), { status });
  };
  return { fetch, calls };
}

function thread(over: Partial<HubspotThread> = {}): HubspotThread {
  return {
    id: '1',
    inboxId: '10',
    latestMessageTimestamp: '2026-12-08T10:00:00.000Z',
    associatedContactId: '7',
    originalChannelId: '1002',
    originalChannelAccountId: '55',
    status: 'OPEN',
    ...over,
  };
}

describe('HubSpot channels (D-237)', () => {
  it('names channels by HubSpot name first, then by well-known ID', () => {
    expect(hubspotChannelKind('1002')).toBe('email');
    expect(hubspotChannelKind('1007')).toBe('whatsapp');
    expect(hubspotChannelKind('1000')).toBe('chat');
    expect(hubspotChannelKind('1011', 'SMS')).toBe('sms');
    expect(hubspotChannelKind('1011', 'TEXT_MESSAGE')).toBe('sms');
    expect(hubspotChannelKind('1009', 'WhatsApp')).toBe('whatsapp');
    expect(hubspotChannelKind('1001', 'FB_MESSENGER')).toBe('messenger');
    expect(hubspotChannelKind('1000', 'LIVE_CHAT')).toBe('chat');
    expect(hubspotChannelKind('1999', 'CALLING')).toBe('other');
    expect(hubspotChannelKind(null)).toBe('other');
  });

  it('labels a channel without a well-known ID from the connection’s channels', () => {
    const kinds = new Map([['1011', 'sms' as const]]);
    expect(hubspotChannelLabel('1011', kinds)).toBe('HubSpot SMS');
    expect(hubspotChannelLabel('1011')).toBe('HubSpot');
    expect(hubspotChannelLabel('1007', kinds)).toBe('HubSpot WhatsApp');
  });

  it('lists channel accounts with their channel kind, leaving archived ones out', async () => {
    const { fetch } = fakeFetch({
      'GET /conversations/v3/conversations/channels': () => [
        200,
        {
          results: [
            { id: '1002', name: 'EMAIL' },
            { id: '1011', name: 'SMS' },
          ],
        },
      ],
      'GET /conversations/v3/conversations/channel-accounts': () => [
        200,
        {
          results: [
            { id: '55', channelId: '1002', name: 'Front desk', inboxId: '10', active: true },
            { id: '56', channelId: 1011, name: 'Guest line', inboxId: 10, active: false },
            { id: '57', channelId: '1002', name: 'Old', inboxId: '10', archived: true },
            { id: 'x', channelId: '1002' },
          ],
        },
      ],
    });
    await expect(listHubspotChannelAccounts('t', { fetch })).resolves.toEqual([
      {
        id: '55',
        channelId: '1002',
        kind: 'email',
        name: 'Front desk',
        inboxId: '10',
        active: true,
      },
      {
        id: '56',
        channelId: '1011',
        kind: 'sms',
        name: 'Guest line',
        inboxId: '10',
        active: false,
      },
    ]);
  });
});

describe('finding the guest’s thread (D-237)', () => {
  it('searches a contact by email, and by a phone number as written and as digits', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /crm/v3/objects/contacts/search': () => [200, { results: [{ id: '7' }] }],
    });
    await expect(
      findHubspotContactId('t', { email: ' Sam@Example.com ' }, { fetch }),
    ).resolves.toBe('7');
    expect(calls[0]?.body).toMatchObject({
      filterGroups: [
        { filters: [{ propertyName: 'email', operator: 'EQ', value: 'sam@example.com' }] },
      ],
      limit: 1,
    });
    await findHubspotContactId('t', { phone: '+44 7700 900123' }, { fetch });
    const phoneSearch = calls[1]?.body as
      | { filterGroups: { filters: { value: string }[] }[] }
      | undefined;
    const groups = phoneSearch?.filterGroups ?? [];
    expect(groups).toHaveLength(5);
    expect(groups.map((g) => g.filters[0]?.value)).toEqual([
      '+44 7700 900123',
      '+44 7700 900123',
      '+44 7700 900123',
      '+447700900123',
      '+447700900123',
    ]);
    expect(phoneDigits('0044 7700 900123')).toBe('+447700900123');
    expect(phoneDigits('12')).toBeNull();
  });

  it('reads a contact’s open and closed threads', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /conversations/v3/conversations/threads': (url) => [
        200,
        {
          results: [
            {
              id: url.searchParams.get('threadStatus') === 'OPEN' ? 1 : 2,
              originalChannelId: '1002',
              status: url.searchParams.get('threadStatus'),
            },
          ],
        },
      ],
    });
    const threads = await listContactThreads('t', '7', { fetch });
    expect(threads.map((t) => [t.id, t.status])).toEqual([
      ['1', 'OPEN'],
      ['2', 'CLOSED'],
    ]);
    expect(calls[0]?.url.searchParams.get('associatedContactId')).toBe('7');
  });

  it('picks the latest open thread on the channel, account and answered inboxes', () => {
    const email = new Set(['1002']);
    const threads = [
      thread({
        id: 'closed-newer',
        status: 'CLOSED',
        latestMessageTimestamp: '2026-12-09T00:00:00Z',
      }),
      thread({ id: 'open-older', latestMessageTimestamp: '2026-12-01T00:00:00Z' }),
      thread({ id: 'open-newer', latestMessageTimestamp: '2026-12-05T00:00:00Z' }),
      thread({
        id: 'chat',
        originalChannelId: '1000',
        latestMessageTimestamp: '2026-12-10T00:00:00Z',
      }),
      thread({ id: 'other-inbox', inboxId: '99', latestMessageTimestamp: '2026-12-10T00:00:00Z' }),
    ];
    expect(pickReplyThread(threads, { channelIds: email, inboxes: ['10'] })?.id).toBe('open-newer');
    expect(pickReplyThread(threads, { channelIds: email, inboxes: 'all' })?.id).toBe('other-inbox');
    // D-356: no inboxes chosen reads no inbox, so there is no thread to reply in.
    expect(pickReplyThread(threads, { channelIds: email, inboxes: [] })).toBeNull();
    expect(
      pickReplyThread(threads, { channelIds: email, channelAccountId: '66', inboxes: 'all' }),
    ).toBeNull();
    expect(pickReplyThread(threads, { channelIds: new Set(['1007']), inboxes: 'all' })).toBeNull();
  });

  it('answers null for a thread or ticket HubSpot no longer has', async () => {
    const { fetch } = fakeFetch({});
    await expect(getHubspotThread('t', '1', { fetch })).resolves.toBeNull();
    await expect(getHubspotTicket('t', '1', { fetch })).resolves.toBeNull();
    const found = fakeFetch({
      'GET /crm/v3/objects/tickets/9': () => [
        200,
        { id: '9', properties: { subject: 'Leak', createdate: '2026-12-08T10:00:00Z' } },
      ],
    });
    await expect(getHubspotTicket('t', '9', { fetch: found.fetch })).resolves.toMatchObject({
      id: '9',
      subject: 'Leak',
    });
  });
});

describe('attachments (D-239)', () => {
  it('keeps name, type, size, file ID and an https link, never anything else', () => {
    expect(
      parseHubspotAttachments([
        {
          type: 'FILE',
          fileId: 123,
          name: 'leak.jpg',
          url: 'https://f.hubspotusercontent.net/leak.jpg',
          fileUsageType: 'IMAGE',
          size: 2048,
        },
        { fileId: '9', fileUsageType: 'VOICE_RECORDING', url: 'http://insecure.example/a' },
        { type: 'FILE', name: 'menu.pdf', mimeType: 'application/pdf', content: 'JVBERi0...' },
        { type: 'QUICK_REPLIES', quickReplies: [{ label: 'Yes' }] },
        { type: 'FILE' },
      ]),
    ).toEqual([
      {
        name: 'leak.jpg',
        type: 'image',
        size: 2048,
        fileId: '123',
        url: 'https://f.hubspotusercontent.net/leak.jpg',
      },
      { name: 'Voice message', type: 'voice_recording', fileId: '9' },
      { name: 'menu.pdf', type: 'application/pdf' },
    ]);
    expect(parseHubspotAttachments('nope')).toEqual([]);
    expect(parseHubspotAttachments(Array.from({ length: 20 }, () => ({ name: 'a' })))).toHaveLength(
      10,
    );
  });

  it('reads attachments on a message', () => {
    expect(
      parseHubspotMessage({
        id: '1',
        type: 'MESSAGE',
        createdAt: '2026-12-08T10:00:00Z',
        attachments: [{ type: 'FILE', fileId: '5', name: 'a.png', fileUsageType: 'IMAGE' }],
      })?.attachments,
    ).toEqual([{ name: 'a.png', type: 'image', fileId: '5' }]);
  });
});

describe('SMS and WhatsApp replies (D-237, D-240)', () => {
  const incoming: HubspotMessage = {
    id: 'g1',
    type: 'MESSAGE',
    direction: 'INCOMING',
    createdAt: '2026-12-08T10:00:00.000Z',
    createdBy: 'V-1',
    text: 'Hi',
    richText: null,
    subject: null,
    channelId: '1011',
    channelAccountId: '56',
    senders: [
      {
        actorId: 'V-1',
        name: null,
        deliveryIdentifier: { type: 'HS_PHONE_NUMBER', value: '+447700900123' },
      },
    ],
    archived: false,
    attachments: [],
    truncationStatus: null,
  };

  it('sends plain text only and answers the message on the step’s channel', () => {
    const body = replyBody(incoming, 'See you at 12:00', 'A-900', { plainText: true });
    expect(body).not.toHaveProperty('richText');
    expect(body).toMatchObject({
      text: 'See you at 12:00',
      channelId: '1011',
      channelAccountId: '56',
      recipients: [{ deliveryIdentifiers: [{ type: 'HS_PHONE_NUMBER', value: '+447700900123' }] }],
    });
    const email = { ...incoming, id: 'g2', channelId: '1002', createdAt: '2026-12-08T11:00:00Z' };
    expect(latestIncoming([incoming, email])?.id).toBe('g2');
    expect(latestIncoming([incoming, email], new Set(['1011']))?.id).toBe('g1');
    expect(latestIncoming([email], new Set(['1011']))).toBeNull();
  });

  it('attaches HubSpot files by link, as HubSpot asks (D-241)', () => {
    const link = 'https://123.fs1.hubspotusercontent-eu1.net/hubfs/123/guide.pdf';
    expect(
      replyBody(incoming, 'Here is the guide', 'A-900', { attachments: [link] }),
    ).toMatchObject({ attachments: [{ type: 'FILE', fileId: link }] });
    expect(replyBody(incoming, 'Hi', 'A-900', { attachments: [] })).not.toHaveProperty(
      'attachments',
    );
  });
});
