import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import {
  alreadySent,
  getHubspotAccount,
  guestText,
  type HubspotMessage,
  hubspotChannelLabel,
  incomingMessagesAfter,
  latestIncoming,
  listChangedThreads,
  listHubspotUsers,
  listNewTickets,
  listTicketThreads,
  parseHubspotMessage,
  personReplied,
  replyBody,
  senderOf,
  sendThreadMessage,
} from './hubspot';

const REPLY_AS = 'A-900';

function message(over: Partial<HubspotMessage> = {}): HubspotMessage {
  return {
    id: 'm1',
    type: 'MESSAGE',
    direction: 'INCOMING',
    createdAt: '2026-12-08T10:00:00.000Z',
    createdBy: 'V-1',
    text: 'Can I check in early?',
    richText: null,
    subject: null,
    channelId: '1000',
    channelAccountId: '55',
    senders: [{ actorId: 'V-1', name: 'Sam Hart', deliveryIdentifier: null }],
    archived: false,
    attachments: [],
    truncationStatus: null,
    ...over,
  };
}

/** A fetch that answers from `routes` (method and path without the query) and records calls. */
function fakeFetch(routes: Record<string, (url: URL, body: unknown) => [number, unknown]>) {
  const calls: { method: string; url: URL; body: unknown; auth: string | null }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    calls.push({ method: init.method ?? 'GET', url, body, auth: headers.get('authorization') });
    const route = routes[`${init.method} ${url.pathname}`];
    if (!route) return new Response('{}', { status: 404 });
    const [status, answer] = route(url, body);
    return new Response(JSON.stringify(answer), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch, calls };
}

describe('HubSpot messages (D-218)', () => {
  it('keeps guest messages after the cursor, oldest first, and skips everything else', () => {
    const after = new Date('2026-12-08T09:00:00.000Z');
    const picked = incomingMessagesAfter(
      [
        message({ id: 'b', createdAt: '2026-12-08T10:05:00.000Z' }),
        message({ id: 'a', createdAt: '2026-12-08T10:00:00.000Z' }),
        message({ id: 'old', createdAt: '2026-12-08T08:59:00.000Z' }),
        message({ id: 'out', direction: 'OUTGOING', createdBy: REPLY_AS }),
        message({ id: 'note', type: 'COMMENT' }),
        message({ id: 'gone', archived: true }),
      ],
      after,
    );
    expect(picked.map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('notices when a person from the team replied, but not the reply-as user', () => {
    expect(personReplied([message()], REPLY_AS)).toBe(false);
    expect(personReplied([message({ direction: 'OUTGOING', createdBy: REPLY_AS })], REPLY_AS)).toBe(
      false,
    );
    expect(personReplied([message({ direction: 'OUTGOING', createdBy: 'A-12' })], REPLY_AS)).toBe(
      true,
    );
    expect(
      personReplied(
        [message({ type: 'COMMENT', direction: 'OUTGOING', createdBy: 'A-12' })],
        REPLY_AS,
      ),
    ).toBe(false);
  });

  it('reads plain text, falls back to rich text without markup, and cuts long messages', () => {
    expect(guestText(message({ text: '  Hello  ' }))).toBe('Hello');
    expect(
      guestText(message({ text: null, richText: '<p>Hi &amp; thanks<br>Room 412</p><div></div>' })),
    ).toBe('Hi & thanks\nRoom 412');
    expect(guestText(message({ text: '   ' }))).toBeNull();
    const long = guestText(message({ text: 'x'.repeat(5000) }));
    expect(long).toHaveLength(4000);
    expect(long?.endsWith('…')).toBe(true);
  });

  it('labels the channel and reads the sender', () => {
    expect(hubspotChannelLabel('1000')).toBe('HubSpot chat');
    expect(hubspotChannelLabel('1002')).toBe('HubSpot email');
    expect(hubspotChannelLabel(null)).toBe('HubSpot');
    expect(
      senderOf(
        message({
          senders: [
            {
              actorId: 'E-sam@example.com',
              name: 'Sam',
              deliveryIdentifier: { type: 'HS_EMAIL_ADDRESS', value: 'sam@example.com' },
            },
          ],
        }),
      ),
    ).toEqual({ name: 'Sam', email: 'sam@example.com', phone: null });
  });

  it('parses what HubSpot returns and drops rows it cannot use', () => {
    expect(parseHubspotMessage({ id: 'x' })).toBeNull();
    expect(
      parseHubspotMessage({
        id: '42',
        type: 'MESSAGE',
        direction: 'INCOMING',
        createdAt: '2026-12-08T10:00:00Z',
        channelId: 1002,
        channelAccountId: '77',
        senders: [
          { actorId: 'V-9', deliveryIdentifier: { type: 'HS_EMAIL_ADDRESS', value: 'a@b.c' } },
        ],
      }),
    ).toMatchObject({ id: '42', channelId: '1002', channelAccountId: '77' });
  });
});

describe('HubSpot replies (D-218)', () => {
  it('answers the latest guest message on its channel, to its senders, as the reply-as user', () => {
    const incoming = message({
      channelId: '1002',
      subject: 'Arrival',
      senders: [
        {
          actorId: 'E-sam@example.com',
          name: 'Sam',
          deliveryIdentifier: { type: 'HS_EMAIL_ADDRESS', value: 'sam@example.com' },
        },
      ],
    });
    expect(replyBody(incoming, 'Yes, from 12:00.\nSee you then <3', REPLY_AS)).toEqual({
      type: 'MESSAGE',
      text: 'Yes, from 12:00.\nSee you then <3',
      richText: '<div>Yes, from 12:00.<br>See you then &lt;3</div>',
      senderActorId: REPLY_AS,
      channelId: '1002',
      channelAccountId: '55',
      recipients: [
        {
          actorId: 'E-sam@example.com',
          name: 'Sam',
          recipientField: 'TO',
          deliveryIdentifiers: [{ type: 'HS_EMAIL_ADDRESS', value: 'sam@example.com' }],
        },
      ],
      subject: 'Re: Arrival',
    });
  });

  it('finds the latest guest message and a reply already posted after a crash', () => {
    const messages = [
      message({ id: 'g1', createdAt: '2026-12-08T10:00:00.000Z' }),
      message({ id: 'g2', createdAt: '2026-12-08T10:01:00.000Z' }),
      message({
        id: 'r1',
        direction: 'OUTGOING',
        createdBy: REPLY_AS,
        text: 'Yes',
        createdAt: '2026-12-08T10:02:00.000Z',
      }),
    ];
    expect(latestIncoming(messages)?.id).toBe('g2');
    expect(alreadySent(messages, REPLY_AS, 'Yes', new Date('2026-12-08T10:01:30.000Z'))?.id).toBe(
      'r1',
    );
    expect(alreadySent(messages, REPLY_AS, 'No', new Date('2026-12-08T10:01:30.000Z'))).toBeNull();
    expect(alreadySent(messages, REPLY_AS, 'Yes', new Date('2026-12-08T10:05:00.000Z'))).toBeNull();
  });
});

describe('HubSpot API calls (D-218)', () => {
  it('sends the token as a bearer and reads the account', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /account-info/v3/details': () => [
        200,
        { portalId: 20000002, uiDomain: 'app-eu1.hubspot.com' },
      ],
    });
    await expect(getHubspotAccount('pat-eu1-secret', { fetch })).resolves.toEqual({
      portalId: '20000002',
      uiDomain: 'app-eu1.hubspot.com',
    });
    expect(calls[0]?.auth).toBe('Bearer pat-eu1-secret');
  });

  it('turns owners into reply-as users and follows pages', async () => {
    const { fetch } = fakeFetch({
      'GET /crm/v3/owners': (url) =>
        url.searchParams.get('after')
          ? [
              200,
              { results: [{ userId: 2, firstName: 'Alex', lastName: 'Bell', email: 'a@x.io' }] },
            ]
          : [
              200,
              {
                results: [{ userId: 1, email: 'z@x.io' }, { id: 'no-user' }],
                paging: { next: { after: '2' } },
              },
            ],
    });
    await expect(listHubspotUsers('t', { fetch })).resolves.toEqual([
      { actorId: 'A-2', name: 'Alex Bell', email: 'a@x.io' },
      { actorId: 'A-1', name: 'z@x.io', email: 'z@x.io' },
    ]);
  });

  it('asks for threads changed after the cursor in the chosen inboxes', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /conversations/v3/conversations/threads': () => [
        200,
        { results: [{ id: '88', inboxId: '7', latestMessageTimestamp: '2026-12-08T10:00:00Z' }] },
      ],
    });
    const threads = await listChangedThreads(
      't',
      { after: new Date('2026-12-08T09:00:00.000Z'), inboxes: ['7', '9'] },
      { fetch },
    );
    expect(threads).toEqual([
      {
        id: '88',
        inboxId: '7',
        latestMessageTimestamp: '2026-12-08T10:00:00Z',
        associatedContactId: null,
        originalChannelId: null,
        originalChannelAccountId: null,
        status: null,
      },
    ]);
    const query = calls[0]?.url.searchParams;
    expect(query?.get('sort')).toBe('latestMessageTimestamp');
    expect(query?.get('latestMessageTimestampAfter')).toBe('2026-12-08T09:00:00.000Z');
    expect(query?.getAll('inboxId')).toEqual(['7', '9']);
  });

  it('asks HubSpot for nothing when no inbox is chosen, and for every inbox only when chosen (D-356)', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /conversations/v3/conversations/threads': () => [200, { results: [] }],
    });
    const after = new Date('2026-12-08T09:00:00.000Z');
    await expect(listChangedThreads('t', { after, inboxes: [] }, { fetch })).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
    await listChangedThreads('t', { after, inboxes: 'all' }, { fetch });
    expect(calls[0]?.url.searchParams.getAll('inboxId')).toEqual([]);
  });

  it('searches tickets created after the cursor and posts replies', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /crm/v3/objects/tickets/search': () => [
        200,
        {
          results: [
            {
              id: '501',
              properties: {
                subject: 'Broken shower',
                content: 'Room 412',
                createdate: '2026-12-08T10:00:00Z',
                hs_ticket_priority: 'HIGH',
              },
            },
          ],
        },
      ],
      'POST /conversations/v3/conversations/threads/88/messages': () => [200, { id: 'sent-1' }],
    });
    await expect(listNewTickets('t', new Date(1_000), { fetch })).resolves.toEqual([
      {
        id: '501',
        createdAt: '2026-12-08T10:00:00Z',
        subject: 'Broken shower',
        description: 'Room 412',
        priority: 'HIGH',
        stage: null,
      },
    ]);
    expect(calls[0]?.body).toMatchObject({
      filterGroups: [{ filters: [{ propertyName: 'createdate', operator: 'GT', value: '1000' }] }],
    });
    await expect(sendThreadMessage('t', '88', { type: 'MESSAGE' }, { fetch })).resolves.toBe(
      'sent-1',
    );
  });

  it('names refusals, missing scopes and rate limits without echoing the body', async () => {
    const answers: Record<string, [number, unknown]> = {
      unauthorized: [401, { message: 'secret detail' }],
      forbidden: [403, { errors: [{ context: { requiredScopes: ['conversations.read'] } }] }],
      rate_limited: [429, {}],
      unavailable: [502, {}],
    };
    for (const [code, answer] of Object.entries(answers)) {
      const { fetch } = fakeFetch({ 'GET /account-info/v3/details': () => answer });
      const error = await getHubspotAccount('t', { fetch }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code });
      expect(String((error as Error).message)).not.toContain('secret');
      if (code === 'forbidden') expect(error).toMatchObject({ missingScope: 'conversations.read' });
    }
  });
});

describe('listTicketThreads (D-320)', () => {
  it('asks for the threads of a ticket, newest message first', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /conversations/v3/conversations/threads': () => [
        200,
        {
          results: [
            { id: '11', latestMessageTimestamp: '2026-12-01T10:00:00Z', status: 'CLOSED' },
            { id: 'bad' },
            { id: '12', latestMessageTimestamp: '2026-12-02T10:00:00Z', status: 'OPEN' },
          ],
        },
      ],
    });
    const threads = await listTicketThreads('tok', '4242', { fetch, baseUrl: 'https://hs.test' });
    expect(threads.map((t) => t.id)).toEqual(['12', '11']);
    expect(calls[0]?.url.searchParams.get('associatedTicketId')).toBe('4242');
    expect(calls[0]?.auth).toBe('Bearer tok');
  });
});
