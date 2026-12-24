// WhatsApp, SMS and email message steps through HubSpot (D-237, D-240) against the real migrations
// and roles: the step answers the guest's existing thread on its channel (named by conversation ID,
// or found by the guest's email address or phone number), once per side-effect key (D-106); test
// runs send nothing (D-32); a step with no connection, channel or thread fails with copy that says
// why. HubSpot is a fake behind an injected fetch.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  conversationMessages,
  type HubspotConnectionId,
  hubspotConnections,
  newId,
  type RunId,
  runMigrations,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import type { FetchLike } from '@weir/integrations';
import { type HubspotChannelAccount, hubspotTokenPurpose } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FakeQueue,
  linearFlow,
  makeTenant,
  publishFlow,
  type Tenant,
  trigger,
} from '../test/harness';
import { createHubspotAdapter, HUBSPOT_CHANNEL_COPY } from './hubspot';
import { createHubspotSendAdapter, HUBSPOT_SEND_COPY } from './hubspot-send';
import type { ChannelMessage } from './types';

const TOKEN = 'pat-eu1-0000-test-token';
const PORTAL = '20000002';
const clock = createFakeClock('2026-12-08T10:05:00.000Z');
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const ACCOUNTS: HubspotChannelAccount[] = [
  { id: '55', channelId: '1000', kind: 'chat', name: 'Website chat', inboxId: '7', active: true },
  {
    id: '56',
    channelId: '1002',
    kind: 'email',
    name: 'stay@weir.example',
    inboxId: '7',
    active: true,
  },
  { id: '57', channelId: '1009', kind: 'sms', name: 'Front desk SMS', inboxId: '7', active: true },
];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const incoming = (id: string, at: string, extra: Record<string, unknown>) => ({
  id,
  type: 'MESSAGE',
  direction: 'INCOMING',
  createdAt: at,
  createdBy: 'V-1',
  ...extra,
});

/** Sam's email thread (88), SMS threads (89 closed, 90 open) and a chat thread (91). */
function fakeHubspot() {
  const state = {
    status: 200,
    postStatus: 200,
    threads: [
      {
        id: '88',
        inboxId: '7',
        status: 'OPEN',
        originalChannelId: '1002',
        originalChannelAccountId: '56',
        latestMessageTimestamp: '2026-12-08T09:00:00.000Z',
      },
      {
        id: '89',
        inboxId: '7',
        status: 'CLOSED',
        originalChannelId: '1009',
        originalChannelAccountId: '57',
        latestMessageTimestamp: '2026-12-08T10:01:00.000Z',
      },
      {
        id: '90',
        inboxId: '7',
        status: 'OPEN',
        originalChannelId: '1009',
        originalChannelAccountId: '57',
        latestMessageTimestamp: '2026-12-08T08:00:00.000Z',
      },
      {
        id: '91',
        inboxId: '7',
        status: 'OPEN',
        originalChannelId: '1000',
        originalChannelAccountId: '55',
        latestMessageTimestamp: '2026-12-08T10:03:00.000Z',
      },
    ] as Record<string, unknown>[],
    messages: new Map<string, Record<string, unknown>[]>([
      [
        '88',
        [
          incoming('e1', '2026-12-08T09:00:00.000Z', {
            text: 'When is check-in?',
            subject: 'Arrival',
            channelId: '1002',
            channelAccountId: '56',
            senders: [
              {
                actorId: 'E-sam@weir.example',
                name: 'Sam Hart',
                deliveryIdentifier: { type: 'HS_EMAIL_ADDRESS', value: 'sam@weir.example' },
              },
            ],
          }),
        ],
      ],
      ['89', []],
      [
        '90',
        [
          incoming('s1', '2026-12-08T08:00:00.000Z', {
            text: 'Is there parking?',
            channelId: '1009',
            channelAccountId: '57',
            senders: [
              {
                actorId: 'V-1',
                name: 'Sam Hart',
                deliveryIdentifier: { type: 'HS_PHONE_NUMBER', value: '+447700900123' },
              },
            ],
          }),
        ],
      ],
      ['91', [incoming('c1', '2026-12-08T10:03:00.000Z', { text: 'Hi', channelId: '1000' })]],
    ]),
    searches: [] as Record<string, unknown>[],
    posted: [] as { threadId: string; body: Record<string, unknown> }[],
    calls: 0,
  };
  const fetch: FetchLike = async (input, init) => {
    state.calls += 1;
    const url = new URL(input);
    const path = url.pathname;
    const method = init.method ?? 'GET';
    if (new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) return json(401, {});
    if (state.status !== 200) return json(state.status, {});
    if (method === 'POST' && path === '/crm/v3/objects/contacts/search') {
      const body = JSON.parse(String(init.body)) as { filterGroups: { filters: unknown[] }[] };
      state.searches.push(body);
      const values = body.filterGroups.flatMap((g) =>
        g.filters.map((f) => (f as { value: string }).value),
      );
      const found = values.some((v) => v === 'sam@weir.example' || v === '+447700900123');
      return json(200, { results: found ? [{ id: '501' }] : [] });
    }
    if (path === '/conversations/v3/conversations/threads') {
      const status = url.searchParams.get('threadStatus');
      const contact = url.searchParams.get('associatedContactId');
      return json(200, {
        results: contact === '501' ? state.threads.filter((t) => t.status === status) : [],
      });
    }
    const one = /^\/conversations\/v3\/conversations\/threads\/(\d+)$/.exec(path);
    if (one?.[1]) {
      const found = state.threads.find((t) => t.id === one[1]);
      return found ? json(200, found) : json(404, {});
    }
    const messages = /^\/conversations\/v3\/conversations\/threads\/(\d+)\/messages$/.exec(path);
    if (messages?.[1]) {
      const threadId = messages[1];
      const list = state.messages.get(threadId);
      if (!list) return json(404, {});
      if (method === 'POST') {
        if (state.postStatus !== 200) return json(state.postStatus, {});
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const id = `sent-${state.posted.length + 1}`;
        state.posted.push({ threadId, body });
        list.push({
          id,
          type: 'MESSAGE',
          direction: 'OUTGOING',
          createdAt: clock.now().toISOString(),
          createdBy: body.senderActorId,
          text: body.text,
        });
        return json(200, { id });
      }
      return json(200, { results: list });
    }
    return json(404, {});
  };
  return { state, fetch };
}

async function connection(
  t: Tenant,
  over: Partial<typeof hubspotConnections.$inferInsert> = {},
): Promise<HubspotConnectionId> {
  const id: HubspotConnectionId = newId('hsc');
  const tokenEnc = await vault.encrypt({ orgId: t.orgId, purpose: hubspotTokenPurpose(id) }, TOKEN);
  await withTenant(t.ctx, (tx) =>
    tx.insert(hubspotConnections).values({
      id,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'Guest help desk',
      portalId: PORTAL,
      uiDomain: 'app-eu1.hubspot.com',
      tokenEnc,
      replyAsActor: 'A-900',
      replyAsName: 'Guest Team',
      // D-356: every inbox is chosen, never implied.
      allInboxes: true,
      messagesAfter: '2026-12-08T10:00:00.000Z',
      ticketsAfter: '2026-12-08T10:00:00.000Z',
      channelAccounts: ACCOUNTS,
      ...over,
    }),
  );
  return id;
}

/** A tenant with a run whose message step sends (a stored message names its run and step). */
async function tenantWithRun(): Promise<Tenant & { runId: RunId }> {
  const t = await makeTenant();
  await publishFlow(t, linearFlow([{ id: 'send' }]));
  const [runId] = await trigger(t, clock, new FakeQueue(clock));
  if (!runId) throw new Error('no run');
  return { ...t, runId };
}

let keys = 0;
function step(t: Tenant & { runId: RunId }, patch: Partial<ChannelMessage> = {}): ChannelMessage {
  keys += 1;
  return {
    tenant: { orgId: t.orgId, workspaceId: t.ws },
    to: 'sam@weir.example',
    text: 'Your room is ready from 12:00.',
    idempotencyKey: `${t.runId}:send:${keys}`,
    runId: t.runId,
    nodeId: 'send',
    test: false,
    now: clock.now(),
    signal: new AbortController().signal,
    ...patch,
  };
}

const rowsOf = (t: Tenant) => withTenant(t.ctx, (tx) => tx.select().from(conversationMessages));

describe('WhatsApp, SMS and email through HubSpot (D-237)', () => {
  it('emails the guest in their email thread, found by address, once per key', async () => {
    const t = await tenantWithRun();
    await connection(t);
    const hub = fakeHubspot();
    const adapter = createHubspotSendAdapter('email', { vault, fetch: hub.fetch });
    // D-241: a file in the HubSpot account, attached by its link.
    const link = `https://${PORTAL}.fs1.hubspotusercontent-eu1.net/hubfs/${PORTAL}/guide.pdf`;
    const message = step(t, { attachments: [link] });
    const first = await adapter.send(message);
    expect(first.duplicate).toBe(false);
    expect(hub.state.posted).toEqual([
      {
        threadId: '88',
        body: expect.objectContaining({
          text: 'Your room is ready from 12:00.',
          richText: '<div>Your room is ready from 12:00.</div>',
          senderActorId: 'A-900',
          channelId: '1002',
          channelAccountId: '56',
          subject: 'Re: Arrival',
          attachments: [{ type: 'FILE', fileId: link }],
        }),
      },
    ]);
    expect(await rowsOf(t)).toEqual([
      expect.objectContaining({
        id: first.messageId,
        channel: 'hubspot',
        direction: 'outbound',
        conversationId: `hubspot-${PORTAL}-88`,
        externalId: 'sent-1',
        nodeId: 'send',
      }),
    ]);
    // A retry of the same attempt sends nothing.
    expect(await adapter.send(message)).toEqual({ messageId: first.messageId, duplicate: true });
    expect(hub.state.posted).toHaveLength(1);
  });

  it('texts the guest in their open SMS thread, found by phone number, as plain text', async () => {
    const t = await tenantWithRun();
    await connection(t);
    const hub = fakeHubspot();
    const adapter = createHubspotSendAdapter('sms', { vault, fetch: hub.fetch });
    await adapter.send(step(t, { to: '+44 7700 900123' }));
    // The open thread wins over the newer closed one; SMS carries no rich text.
    expect(hub.state.posted).toHaveLength(1);
    expect(hub.state.posted[0]?.threadId).toBe('90');
    expect(hub.state.posted[0]?.body).toMatchObject({ channelId: '1009', channelAccountId: '57' });
    expect(hub.state.posted[0]?.body).not.toHaveProperty('richText');
    expect(hub.state.searches[0]).toMatchObject({
      filterGroups: expect.arrayContaining([
        { filters: [{ propertyName: 'mobilephone', operator: 'EQ', value: '+44 7700 900123' }] },
        { filters: [{ propertyName: 'phone', operator: 'EQ', value: '+447700900123' }] },
      ]),
    });

    // Too long for one SMS reply: refused before HubSpot is asked.
    const calls = hub.state.calls;
    await expect(
      adapter.send(step(t, { to: '+447700900123', text: 'x'.repeat(1601) })),
    ).rejects.toMatchObject({ message: HUBSPOT_SEND_COPY.smsTooLong, retryable: false });
    expect(hub.state.calls).toBe(calls);
  });

  it('answers a conversation ID only on the step’s channel, in the same account', async () => {
    const t = await tenantWithRun();
    await connection(t);
    const hub = fakeHubspot();
    const sms = createHubspotSendAdapter('sms', { vault, fetch: hub.fetch });
    await sms.send(step(t, { to: `hubspot-${PORTAL}-90` }));
    expect(hub.state.posted.map((p) => p.threadId)).toEqual(['90']);
    // The chat thread has no SMS message to answer.
    await expect(sms.send(step(t, { to: `hubspot-${PORTAL}-91` }))).rejects.toMatchObject({
      message: HUBSPOT_SEND_COPY.noThread('sms'),
      retryable: false,
    });
    await expect(sms.send(step(t, { to: 'hubspot-999-90' }))).rejects.toMatchObject({
      message: HUBSPOT_SEND_COPY.otherAccount,
    });
    await expect(sms.send(step(t, { to: 'not a recipient' }))).rejects.toMatchObject({
      message: HUBSPOT_SEND_COPY.badRecipient,
    });
    expect(hub.state.posted).toHaveLength(1);
    // Only the message that was sent is stored.
    expect((await rowsOf(t)).map((row) => row.conversationId)).toEqual([`hubspot-${PORTAL}-90`]);
  });

  it('fails with clear copy when HubSpot cannot start the conversation', async () => {
    const t = await tenantWithRun();
    await connection(t);
    const hub = fakeHubspot();
    // A guest HubSpot does not know: HubSpot's API cannot start a new thread.
    await expect(
      createHubspotSendAdapter('email', { vault, fetch: hub.fetch }).send(
        step(t, { to: 'new.guest@weir.example' }),
      ),
    ).rejects.toMatchObject({ message: HUBSPOT_SEND_COPY.noThread('email'), retryable: false });
    // No connection has WhatsApp.
    await expect(
      createHubspotSendAdapter('whatsapp', { vault, fetch: hub.fetch }).send(
        step(t, { to: '+447700900123' }),
      ),
    ).rejects.toMatchObject({ message: HUBSPOT_SEND_COPY.noConnection('whatsapp') });
    expect(hub.state.posted).toEqual([]);
    expect(await rowsOf(t)).toEqual([]);
  });

  it('uses the chosen connection and account, and refuses one that is paused or gone', async () => {
    const t = await tenantWithRun();
    await connection(t);
    const paused = await connection(t, { portalId: '146013', status: 'paused', name: 'Old desk' });
    const hub = fakeHubspot();
    const email = createHubspotSendAdapter('email', { vault, fetch: hub.fetch });
    await expect(email.send(step(t, { via: { connectionId: paused } }))).rejects.toMatchObject({
      message: HUBSPOT_SEND_COPY.paused('Old desk'),
      retryable: false,
    });
    await expect(
      email.send(step(t, { via: { connectionId: newId('hsc') } })),
    ).rejects.toMatchObject({ message: HUBSPOT_SEND_COPY.connectionGone });
    // The guest has no thread on another email account.
    await expect(email.send(step(t, { via: { channelAccountId: '999' } }))).rejects.toMatchObject({
      message: HUBSPOT_SEND_COPY.noThread('email'),
    });
    expect(hub.state.posted).toEqual([]);
  });

  it('stores test-run messages without reading or sending through HubSpot (D-32)', async () => {
    const t = await tenantWithRun();
    await connection(t);
    const hub = fakeHubspot();
    const result = await createHubspotSendAdapter('sms', { vault, fetch: hub.fetch }).send(
      step(t, { to: '+447700900123', test: true }),
    );
    expect(result.duplicate).toBe(false);
    expect(hub.state.calls).toBe(0);
    expect(await rowsOf(t)).toEqual([
      expect.objectContaining({ test: true, externalId: null, channel: 'hubspot' }),
    ]);
  });

  it('names HubSpot’s refusal of a WhatsApp message (D-237)', async () => {
    const t = await tenantWithRun();
    await connection(t, {
      channelAccounts: [
        ...ACCOUNTS,
        {
          id: '58',
          channelId: '1007',
          kind: 'whatsapp',
          name: 'WhatsApp',
          inboxId: '7',
          active: true,
        },
      ],
    });
    const hub = fakeHubspot();
    hub.state.threads.push({
      id: '92',
      inboxId: '7',
      status: 'OPEN',
      originalChannelId: '1007',
      originalChannelAccountId: '58',
      latestMessageTimestamp: '2026-12-08T10:04:00.000Z',
    });
    hub.state.messages.set('92', [
      incoming('w1', '2026-12-08T10:04:00.000Z', { text: 'Hello', channelId: '1007' }),
    ]);
    hub.state.postStatus = 400;
    await expect(
      createHubspotSendAdapter('whatsapp', { vault, fetch: hub.fetch }).send(
        step(t, { to: `hubspot-${PORTAL}-92` }),
      ),
    ).rejects.toMatchObject({ message: HUBSPOT_SEND_COPY.whatsappRefused, retryable: false });
  });
});

describe('agent replies on SMS threads (D-240)', () => {
  it('replies in plain text and refuses an SMS reply that is too long', async () => {
    const t = await tenantWithRun();
    const id = await connection(t);
    const hub = fakeHubspot();
    // The guest's SMS thread is a conversation the connection owns (the poller claimed it).
    const conversationId = `hubspot-${PORTAL}-90`;
    await publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: 'guest.message.received',
        data: { conversationId, message: 'Is there parking?', channel: 'HubSpot SMS' },
        source: { kind: 'channel', id, label: 'Guest help desk' },
        principal: {
          kind: 'integration',
          integration: 'hubspot',
          connectionId: id,
          workspaceId: t.ws,
        },
        idempotencyBasis: { kind: 'channel', conversationId, clientMessageId: 's1' },
        meta: { conversationId },
      },
      { clock, router: createFlowRouter({ queue: new FakeQueue(clock) }) },
    );
    const adapter = createHubspotAdapter({ vault, fetch: hub.fetch });
    await adapter.send(step(t, { to: conversationId, text: 'Yes, in bay 4.' }));
    expect(hub.state.posted).toEqual([
      {
        threadId: '90',
        body: expect.objectContaining({ text: 'Yes, in bay 4.', channelId: '1009' }),
      },
    ]);
    expect(hub.state.posted[0]?.body).not.toHaveProperty('richText');
    await expect(
      adapter.send(step(t, { to: conversationId, text: 'x'.repeat(1601) })),
    ).rejects.toMatchObject({ message: HUBSPOT_CHANNEL_COPY.smsTooLong, retryable: false });
    expect(hub.state.posted).toHaveLength(1);
  });
});
