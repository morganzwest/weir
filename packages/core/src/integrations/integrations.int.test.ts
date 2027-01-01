// HubSpot connections, the HubSpot poller and Teams channels against the real migrations and roles
// (D-218, D-219, SEC-01, SEC-03), and HubSpot channel accounts, webhooks and attachments (D-237,
// D-238, D-239). HubSpot and Teams are fakes behind an injected fetch; nothing leaves the machine.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  createNotifier,
  type HubspotConnectionId,
  hubspotConnections,
  type JobQueue,
  newId,
  notificationTargets,
  runMigrations,
  schema,
  type TenantCtx,
  teamsChannel,
  withTenant,
} from '@weir/db';
import { createFlowRouter, type GatewayDeps } from '@weir/gateway';
import { type FetchLike, hubspotSignatureV3 } from '@weir/integrations';
import {
  blankFlowDraft,
  Conflict,
  type FlowDraft,
  Forbidden,
  HUBSPOT_TICKET_EVENT,
  hubspotTokenPurpose,
  hubspotWebhookSecretPurpose,
  INTEGRATION_COPY,
  QUEUE_NAMES,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateFlowDraft } from '../flows/validate';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  createHubspotConnection,
  deleteHubspotConnection,
  hubspotInboxOptions,
  type IntegrationActor,
  listHubspotConnections,
  listHubspotSendConnections,
  pollHubspotConnection,
  updateHubspotConnection,
} from './hubspot';
import { receiveHubspotWebhook, syncHubspotItem } from './hubspot-webhooks';
import {
  createTeamsTarget,
  deliverTeamsNotification,
  listTeamsTargets,
  sendTeamsTestCard,
  updateTeamsTarget,
} from './teams';

const { events, ledgerEntries, policies } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const TOKEN = 'pat-eu1-0000-test-token';
const PORTAL = '20000002';
const CONNECTED = new Date('2026-12-08T10:00:00.000Z');
const at = (time: string) => `2026-12-08T${time}.000Z`;
const clockAt = (time: string) => ({ now: () => new Date(at(time)) });

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `integrations${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `Integrations ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): IntegrationActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

const tenantOf = (created: SignUpCreated): TenantCtx => actorOf(created).tenant;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A HubSpot account in memory: threads, messages, tickets and one contact. */
function fakeHubspot() {
  const state = {
    status: 200,
    threads: [] as Record<string, unknown>[],
    messages: new Map<string, Record<string, unknown>[]>(),
    tickets: [] as Record<string, unknown>[],
    channelAccounts: [
      { id: '55', channelId: '1000', name: 'Website chat', inboxId: '7', active: true },
      { id: '56', channelId: '1002', name: 'stay@weir.example', inboxId: '7', active: true },
      { id: '57', channelId: '1009', name: 'Front desk SMS', inboxId: '7', active: true },
      { id: '58', channelId: '1009', name: 'Old SMS', inboxId: '7', archived: true },
    ] as Record<string, unknown>[],
    calls: [] as string[],
    /** D-321: whole emails by message ID; a number answers with that status instead. */
    originals: new Map<string, { text: string } | number>(),
  };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    state.calls.push(`${method} ${url.pathname}`);
    if (new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) return json(401, {});
    if (state.status !== 200) return json(state.status, {});
    const path = url.pathname;
    if (path === '/account-info/v3/details') {
      return json(200, { portalId: Number(PORTAL), uiDomain: 'app-eu1.hubspot.com' });
    }
    if (path === '/crm/v3/owners') {
      return json(200, {
        results: [
          { userId: 900, firstName: 'Guest', lastName: 'Team', email: 'team@weir.example' },
          { userId: 12, firstName: 'Alex', lastName: 'Bell', email: 'alex@weir.example' },
        ],
      });
    }
    if (path === '/conversations/v3/conversations/inboxes') {
      return json(200, { results: [{ id: '7', name: 'Guest chat' }] });
    }
    // D-237: the account's channels and channel accounts.
    if (path === '/conversations/v3/conversations/channels') {
      return json(200, {
        results: [
          { id: '1000', name: 'LIVE_CHAT' },
          { id: '1002', name: 'EMAIL' },
          { id: '1009', name: 'SMS' },
        ],
      });
    }
    if (path === '/conversations/v3/conversations/channel-accounts') {
      return json(200, { results: state.channelAccounts });
    }
    if (path === '/conversations/v3/conversations/threads') {
      return json(200, { results: state.threads });
    }
    const one = /^\/conversations\/v3\/conversations\/threads\/([^/]+)$/.exec(path);
    if (one?.[1]) {
      const found = state.threads.find((t) => t.id === one[1]);
      return found ? json(200, found) : json(404, {});
    }
    const original =
      /^\/conversations\/v3\/conversations\/threads\/[^/]+\/messages\/([^/]+)\/original-content$/.exec(
        path,
      );
    if (original?.[1]) {
      const answer = state.originals.get(original[1]);
      if (answer === undefined) return json(404, {});
      return typeof answer === 'number' ? json(answer, {}) : json(200, answer);
    }
    const thread = /^\/conversations\/v3\/conversations\/threads\/([^/]+)\/messages$/.exec(path);
    if (thread?.[1]) return json(200, { results: state.messages.get(thread[1]) ?? [] });
    const ticket = /^\/crm\/v3\/objects\/tickets\/(\d+)$/.exec(path);
    if (method === 'GET' && ticket?.[1]) {
      const found = state.tickets.find((t) => t.id === ticket[1]);
      return found ? json(200, found) : json(404, {});
    }
    if (path === '/crm/v3/objects/contacts/501') {
      return json(200, {
        id: '501',
        properties: { firstname: 'Sam', lastname: 'Hart', email: 'sam@weir.example' },
      });
    }
    if (method === 'POST' && path === '/crm/v3/objects/tickets/search') {
      return json(200, { results: state.tickets });
    }
    return json(404, {});
  };
  return { state, fetch };
}

function guestMessage(
  id: string,
  createdAt: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    type: 'MESSAGE',
    direction: 'INCOMING',
    createdAt,
    createdBy: 'V-1',
    text,
    channelId: '1000',
    channelAccountId: '55',
    senders: [{ actorId: 'V-1', name: 'Sam Hart' }],
    ...extra,
  };
}

function recordingQueue(): JobQueue & { sent: { queue: string; data: unknown }[] } {
  const sent: { queue: string; data: unknown }[] = [];
  return {
    sent,
    async send(_tx, queue, data) {
      sent.push({ queue, data });
      return String(sent.length);
    },
    async schedule(_tx, queue, data) {
      sent.push({ queue, data });
      return String(sent.length);
    },
    async cancelQueued() {
      return 0;
    },
  };
}

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('HubSpot connections (D-218)', () => {
  it('seals the token, never returns it and writes the ledger without it', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const created = await createHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Guest help desk', token: TOKEN, replyAs: 'A-900', inboxIds: ['7'] },
      { vault, fetch: hub.fetch, now: () => CONNECTED },
    );
    expect(created).toMatchObject({
      id: expect.stringMatching(/^hsc_/),
      name: 'Guest help desk',
      portalId: PORTAL,
      uiDomain: 'app-eu1.hubspot.com',
      replyAs: 'A-900',
      replyAsName: 'Guest Team',
      inboxIds: ['7'],
      tickets: true,
      handoff: true,
      status: 'active',
      lastError: null,
    });
    expect(JSON.stringify(created)).not.toContain(TOKEN);

    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, created.id as HubspotConnectionId)),
    );
    expect(row?.tokenEnc).toMatch(/^cv1\./);
    expect(row?.messagesAfter).toBe(CONNECTED.toISOString());
    expect(
      await vault.decrypt(
        { orgId: acme.orgId, purpose: hubspotTokenPurpose(created.id) },
        row?.tokenEnc ?? '',
      ),
    ).toBe(TOKEN);

    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'integration.connected')),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      summary: 'HubSpot account “Guest help desk” connected',
      subject: { kind: 'hubspot_connection', id: created.id },
      payload: { kind: 'hubspot', portalId: PORTAL, inboxes: 1 },
    });
    expect(JSON.stringify(entries)).not.toContain(TOKEN);
  });

  it('refuses builders, unknown users and inboxes, refused tokens and a second copy', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const deps = { vault, fetch: hub.fetch };
    const input = { token: TOKEN, replyAs: 'A-900', inboxIds: ['7'] };
    await expect(
      createHubspotConnection(actorOf(acme, 'builder'), acme.workspaceId, input, deps),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      createHubspotConnection(actorOf(acme), acme.workspaceId, { ...input, replyAs: 'A-1' }, deps),
    ).rejects.toMatchObject({ message: INTEGRATION_COPY.hubspot.replyAsUnknown });
    await expect(
      createHubspotConnection(actorOf(acme), acme.workspaceId, { ...input, inboxIds: ['8'] }, deps),
    ).rejects.toMatchObject({ message: INTEGRATION_COPY.hubspot.inboxUnknown });
    // D-356: choosing no inbox is refused; it never means every inbox.
    await expect(
      createHubspotConnection(actorOf(acme), acme.workspaceId, { ...input, inboxIds: [] }, deps),
    ).rejects.toMatchObject({ issues: [{ path: 'inboxIds' }] });
    await expect(
      createHubspotConnection(
        actorOf(acme),
        acme.workspaceId,
        { ...input, token: 'pat-eu1-wrong' },
        deps,
      ),
    ).rejects.toMatchObject({ message: INTEGRATION_COPY.hubspot.tokenRefused });
    await createHubspotConnection(actorOf(acme), acme.workspaceId, input, deps);
    await expect(
      createHubspotConnection(actorOf(acme), acme.workspaceId, input, deps),
    ).rejects.toBeInstanceOf(Conflict);
    // Another organisation sees none of it.
    const bravo = await signUp();
    expect(await listHubspotConnections(actorOf(bravo), bravo.workspaceId)).toEqual([]);
  });
});

describe('HubSpot inboxes for agents (D-355)', () => {
  it('lists the inboxes each connection answers, with names, to any member', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    await createHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      { token: TOKEN, replyAs: 'A-900', inboxIds: ['7'] },
      { vault, fetch: hub.fetch, now: () => CONNECTED },
    );
    const read = await hubspotInboxOptions(actorOf(acme, 'approver'), acme.workspaceId, {
      vault,
      fetch: hub.fetch,
    });
    expect(read).toEqual({
      options: [{ key: `hubspot:${PORTAL}:7`, name: 'Guest chat', connection: expect.any(String) }],
      unavailable: false,
    });
    // HubSpot cannot be reached: the connection's chosen inboxes are offered without names.
    const down = await hubspotInboxOptions(actorOf(acme), acme.workspaceId, {
      vault,
      fetch: async () => {
        throw new Error('offline');
      },
    });
    expect(down).toEqual({
      options: [{ key: `hubspot:${PORTAL}:7`, name: 'Inbox 7', connection: expect.any(String) }],
      unavailable: true,
    });
    const bravo = await signUp();
    expect(await hubspotInboxOptions(actorOf(bravo), bravo.workspaceId, { vault })).toEqual({
      options: [],
      unavailable: false,
    });
  });
});

describe('HubSpot poller (D-218)', () => {
  async function connected() {
    const acme = await signUp();
    const hub = fakeHubspot();
    const connection = await createHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      { token: TOKEN, replyAs: 'A-900', allInboxes: true },
      { vault, fetch: hub.fetch, now: () => CONNECTED },
    );
    const target = {
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      connectionId: connection.id,
    };
    const queue = recordingQueue();
    const poll = (time: string) =>
      pollHubspotConnection(target, {
        vault,
        fetch: hub.fetch,
        clock: clockAt(time),
        gateway: { router: createFlowRouter({ queue }) },
      });
    const eventsOf = () =>
      withTenant(tenantOf(acme), (tx) =>
        tx
          .select()
          .from(events)
          .where(eq(events.workspaceId, acme.workspaceId))
          .orderBy(asc(events.ts), asc(events.id)),
      );
    const rowOf = async () => {
      const [row] = await withTenant(tenantOf(acme), (tx) =>
        tx
          .select()
          .from(hubspotConnections)
          .where(eq(hubspotConnections.id, connection.id as HubspotConnectionId)),
      );
      return row;
    };
    return { acme, hub, connection, poll, eventsOf, rowOf };
  }

  it('publishes new guest messages once, through the gateway, as the connection', async () => {
    const { hub, connection, poll, eventsOf, rowOf } = await connected();
    hub.state.threads = [
      {
        id: '88',
        inboxId: '7',
        latestMessageTimestamp: at('10:04:30'),
        associatedContactId: '501',
      },
    ];
    hub.state.messages.set('88', [
      guestMessage('m-old', at('09:59:00'), 'Sent before connecting'),
      guestMessage('m1', at('10:01:00'), 'Can I check in early?'),
      // An email in the same thread carries its subject (D-222).
      guestMessage('m2', at('10:04:30'), 'And is there parking?', {
        channelId: '1002',
        subject: ' Parking ',
      }),
    ]);
    expect(await poll('10:05:00')).toEqual({ status: 'active', messages: 2, tickets: 0 });

    const published = await eventsOf();
    expect(published.map((e) => [e.name, e.status])).toEqual([
      ['guest.message.received', 'accepted'],
      ['guest.message.received', 'accepted'],
    ]);
    expect(published[0]).toMatchObject({
      source: { kind: 'channel', id: connection.id },
      // D-355: the inbox, for agents limited to some inboxes.
      meta: { conversationId: `hubspot-${PORTAL}-88`, inboxKey: `hubspot:${PORTAL}:7` },
      data: {
        conversationId: `hubspot-${PORTAL}-88`,
        channel: 'HubSpot chat',
        guestName: 'Sam Hart',
        email: 'sam@weir.example',
        message: 'Can I check in early?',
      },
    });
    expect(published[1]?.data).toMatchObject({ channel: 'HubSpot email', subject: 'Parking' });
    expect(published[0]?.data).not.toHaveProperty('subject');
    // The cursor trails the poll by a minute.
    expect((await rowOf())?.messagesAfter).toBe(at('10:04:00'));

    // The next poll reads m2 again (inside the overlap) and recognises it: nothing new, nothing
    // blocked as a duplicate.
    expect(await poll('10:05:20')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    expect(await eventsOf()).toHaveLength(2);
    hub.state.messages.get('88')?.push(guestMessage('m3', at('10:05:30'), 'Thanks!'));
    expect(await poll('10:06:00')).toMatchObject({ messages: 1 });
    const statuses = (await eventsOf()).map((e) => e.status);
    expect(statuses).toEqual(['accepted', 'accepted', 'accepted']);
  });

  it('reads cut emails whole, newest reply first, and keeps the cut text when it cannot (D-321)', async () => {
    const { hub, poll, eventsOf } = await connected();
    hub.state.threads = [{ id: '90', inboxId: '7', latestMessageTimestamp: at('10:03:00') }];
    const email = { channelId: '1002', channelAccountId: '56' };
    hub.state.messages.set('90', [
      guestMessage(
        'e1',
        at('10:01:00'),
        "You don't often get email from sam@example.com. Learn why this is important\nCan we check in at 1pm?",
        {
          ...email,
          subject: 'Fw: Check in details - Booking B7K2M4P9-001',
          truncationStatus: 'TRUNCATED_TO_MOST_RECENT_REPLY',
        },
      ),
      // A reply without a subject takes the thread's; its whole email cannot be read just now.
      guestMessage('e2', at('10:02:00'), 'Also, is there parking?', {
        ...email,
        truncationStatus: 'TRUNCATED_TO_MOST_RECENT_REPLY',
      }),
    ]);
    hub.state.originals.set('e1', {
      text: [
        "You don't often get email from sam@example.com. Learn why this is important",
        'Can we check in at 1pm?',
        '',
        '---------- Forwarded message ---------',
        'From: Arvel Stays',
        'Subject: Check in details - Booking B7K2M4P9-001',
        '',
        'Your booking B7K2M4P9-001 at Quay House, flat 4.',
      ].join('\r\n'),
    });
    hub.state.originals.set('e2', 500);
    expect(await poll('10:05:00')).toMatchObject({ status: 'active', messages: 2 });

    const [first, second] = await eventsOf();
    expect(first?.data).toMatchObject({
      channel: 'HubSpot email',
      subject: 'Fw: Check in details - Booking B7K2M4P9-001',
      message: [
        'Can we check in at 1pm?',
        '',
        'Earlier in this email thread:',
        '---------- Forwarded message ---------',
        'From: Arvel Stays',
        'Subject: Check in details - Booking B7K2M4P9-001',
        '',
        'Your booking B7K2M4P9-001 at Quay House, flat 4.',
      ].join('\n'),
    });
    expect(second?.data).toMatchObject({
      subject: 'Fw: Check in details - Booking B7K2M4P9-001',
      message: 'Also, is there parking?',
    });
    expect(hub.state.calls.filter((c) => c.endsWith('/original-content'))).toHaveLength(2);

    // Published messages are recognised before anything is fetched again.
    expect(await poll('10:05:20')).toMatchObject({ messages: 0 });
    expect(hub.state.calls.filter((c) => c.endsWith('/original-content'))).toHaveLength(2);
  });

  it('stays out of threads a person from the team answered (hand-off)', async () => {
    const { hub, poll, eventsOf } = await connected();
    hub.state.threads = [{ id: '89', inboxId: '7', latestMessageTimestamp: at('10:03:00') }];
    hub.state.messages.set('89', [
      guestMessage('g1', at('10:02:00'), 'Hello?'),
      {
        ...guestMessage('p1', at('10:03:00'), 'Hi, Alex here'),
        direction: 'OUTGOING',
        createdBy: 'A-12',
      },
    ]);
    expect(await poll('10:05:00')).toMatchObject({ messages: 0 });
    expect(await eventsOf()).toEqual([]);
  });

  it('publishes each new ticket once', async () => {
    const { hub, poll, eventsOf } = await connected();
    hub.state.tickets = [
      {
        id: '501',
        properties: {
          subject: 'Broken shower',
          content: 'Room 412',
          createdate: at('10:03:00'),
          hs_ticket_priority: 'HIGH',
        },
      },
    ];
    expect(await poll('10:05:00')).toMatchObject({ tickets: 1 });
    expect(await poll('10:05:20')).toMatchObject({ tickets: 0 });
    const published = await eventsOf();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      name: HUBSPOT_TICKET_EVENT,
      status: 'accepted',
      data: {
        ticketId: '501',
        subject: 'Broken shower',
        description: 'Room 412',
        priority: 'HIGH',
        url: `https://app-eu1.hubspot.com/contacts/${PORTAL}/record/0-5/501`,
      },
    });
  });

  it('keeps the cursor on a HubSpot outage and stops on a refused token until it is replaced', async () => {
    const { acme, hub, connection, poll, rowOf } = await connected();
    hub.state.status = 503;
    expect(await poll('10:05:00')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    expect(await rowOf()).toMatchObject({
      status: 'active',
      messagesAfter: CONNECTED.toISOString(),
      lastError: INTEGRATION_COPY.hubspot.unreachable,
    });
    hub.state.status = 401;
    expect(await poll('10:05:20')).toMatchObject({ status: 'failed' });
    expect(await rowOf()).toMatchObject({
      status: 'failed',
      lastError: INTEGRATION_COPY.hubspot.tokenRefused,
    });
    const calls = hub.state.calls.length;
    expect(await poll('10:05:40')).toMatchObject({ status: 'failed' });
    expect(hub.state.calls).toHaveLength(calls);

    // A new token for the same account makes it active again and reads from now on.
    hub.state.status = 200;
    const resumed = await updateHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { token: TOKEN },
      { vault, fetch: hub.fetch, now: () => new Date(at('11:00:00')) },
    );
    expect(resumed).toMatchObject({ status: 'active', lastError: null });
    expect((await rowOf())?.messagesAfter).toBe(at('11:00:00'));
  });

  it('reads no inbox until set-up is finished, then reads only what arrives after (D-356)', async () => {
    const { acme, hub, connection, poll, eventsOf, rowOf } = await connected();
    // What a "Connect with HubSpot" install looks like before its set-up is finished.
    await withTenant(tenantOf(acme), (tx) =>
      tx
        .update(hubspotConnections)
        .set({ allInboxes: false, inboxIds: [] })
        .where(eq(hubspotConnections.id, connection.id as HubspotConnectionId)),
    );
    hub.state.threads = [
      {
        id: '88',
        inboxId: '7',
        latestMessageTimestamp: at('10:04:30'),
        associatedContactId: '501',
      },
    ];
    hub.state.messages.set('88', [guestMessage('m1', at('10:04:30'), 'Hello?')]);
    expect(await poll('10:05:00')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    // HubSpot is not even asked for threads, and the cursor keeps up with the clock.
    expect(hub.state.calls).not.toContain('GET /conversations/v3/conversations/threads');
    expect(await eventsOf()).toEqual([]);
    expect((await rowOf())?.messagesAfter).toBe(at('10:04:00'));

    // Choosing no inbox is refused; finishing set-up reads from now on, so m1 is never answered.
    const update = (input: Record<string, unknown>) =>
      updateHubspotConnection(actorOf(acme), acme.workspaceId, connection.id, input, {
        vault,
        fetch: hub.fetch,
        now: () => new Date(at('10:06:00')),
      });
    await expect(update({ inboxIds: [] })).rejects.toMatchObject({
      message: INTEGRATION_COPY.hubspot.inboxesNeeded,
    });
    expect(await update({ inboxIds: ['7'], allInboxes: false })).toMatchObject({
      inboxIds: ['7'],
      allInboxes: false,
    });
    expect((await rowOf())?.messagesAfter).toBe(at('10:06:00'));
    expect(await poll('10:06:20')).toMatchObject({ messages: 0 });

    // Every inbox is its own choice; it clears the list, so turning it off needs inboxes again.
    expect(await update({ allInboxes: true })).toMatchObject({ allInboxes: true, inboxIds: [] });
    await expect(update({ allInboxes: false })).rejects.toMatchObject({
      message: INTEGRATION_COPY.hubspot.inboxesNeeded,
    });
  });

  it('stops polling a disconnected account and records the disconnection', async () => {
    const { acme, connection, poll } = await connected();
    await deleteHubspotConnection(actorOf(acme), acme.workspaceId, connection.id);
    expect(await poll('10:05:00')).toEqual({ status: 'gone', messages: 0, tickets: 0 });
    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ summary: ledgerEntries.summary })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'integration.disconnected')),
    );
    expect(entries).toEqual([{ summary: 'HubSpot account “HubSpot” disconnected' }]);
  });
});

describe('HubSpot channels, webhooks and attachments (D-237, D-238, D-239)', () => {
  const SECRET = 'hubspot-app-client-secret-0001';

  async function connected() {
    const acme = await signUp();
    const hub = fakeHubspot();
    const connection = await createHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      { token: TOKEN, replyAs: 'A-900', allInboxes: true },
      { vault, fetch: hub.fetch, now: () => CONNECTED },
    );
    const target = {
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      connectionId: connection.id,
    };
    const router = createFlowRouter({ queue: recordingQueue() });
    const deps = (time: string, gateway: Partial<GatewayDeps> = {}) => ({
      vault,
      fetch: hub.fetch,
      clock: clockAt(time),
      gateway: { router, ...gateway },
    });
    const poll = (time: string, gateway?: Partial<GatewayDeps>) =>
      pollHubspotConnection(target, deps(time, gateway));
    const sync = (data: unknown, time = '10:06:05') => syncHubspotItem(data, deps(time));
    const setWebhooks = (input: { webhooks: boolean; appSecret?: string }) =>
      updateHubspotConnection(actorOf(acme), acme.workspaceId, connection.id, input, {
        vault,
        fetch: hub.fetch,
        now: () => new Date(at('10:01:00')),
      });
    const eventsOf = () =>
      withTenant(tenantOf(acme), (tx) =>
        tx
          .select()
          .from(events)
          .where(eq(events.workspaceId, acme.workspaceId))
          .orderBy(asc(events.ts), asc(events.id)),
      );
    const rowOf = async () => {
      const [row] = await withTenant(tenantOf(acme), (tx) =>
        tx
          .select()
          .from(hubspotConnections)
          .where(eq(hubspotConnections.id, connection.id as HubspotConnectionId)),
      );
      return row;
    };
    /** One event a minute for the connection, so the second one is refused. */
    const limitToOneAMinute = () =>
      withTenant(tenantOf(acme), (tx) =>
        tx
          .update(policies)
          .set({ sourceRateLimit: 1 })
          .where(eq(policies.workspaceId, acme.workspaceId)),
      );
    /** What the agent was given, in order: message texts and ticket subjects. */
    const acceptedOf = async () =>
      (await eventsOf())
        .filter((e) => e.status === 'accepted')
        .map((e) => e.data.message ?? e.data.subject);
    return {
      acme,
      hub,
      connection,
      target,
      poll,
      sync,
      setWebhooks,
      eventsOf,
      rowOf,
      limitToOneAMinute,
      acceptedOf,
    };
  }

  it('keeps the channel accounts and lists what message steps can send on', async () => {
    const { acme, connection } = await connected();
    expect(connection.channelAccounts).toEqual([
      {
        id: '55',
        channelId: '1000',
        kind: 'chat',
        name: 'Website chat',
        inboxId: '7',
        active: true,
      },
      {
        id: '56',
        channelId: '1002',
        kind: 'email',
        name: 'stay@weir.example',
        inboxId: '7',
        active: true,
      },
      {
        id: '57',
        channelId: '1009',
        kind: 'sms',
        name: 'Front desk SMS',
        inboxId: '7',
        active: true,
      },
    ]);
    expect(await listHubspotSendConnections(tenantOf(acme), acme.workspaceId)).toEqual([
      {
        id: connection.id,
        name: 'HubSpot',
        status: 'active',
        accounts: [
          { id: '57', kind: 'sms', name: 'Front desk SMS' },
          { id: '56', kind: 'email', name: 'stay@weir.example' },
        ],
      },
    ]);
    // Another organisation cannot ask for this workspace.
    const bravo = await signUp();
    await expect(listHubspotSendConnections(tenantOf(bravo), acme.workspaceId)).rejects.toThrow();
    expect(await listHubspotSendConnections(tenantOf(bravo), bravo.workspaceId)).toEqual([]);

    // Flow validation reads the same accounts: SMS can be sent, WhatsApp cannot.
    const blank = blankFlowDraft({ kind: 'event', name: 'guest.message.received' });
    const withMessage = (channel: string): FlowDraft => ({
      ...blank,
      nodes: [
        ...blank.nodes,
        {
          id: 'n2',
          type: 'message',
          name: 'Text the guest',
          x: 400,
          y: 180,
          cfg: { channel, to: '{{ event.data.phone }}', template: 'Your room is ready.' },
        },
      ],
      edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
    });
    const errorsOf = async (channel: string, workspace = acme) =>
      (
        await validateFlowDraft(actorOf(workspace), workspace.workspaceId, withMessage(channel))
      ).errors.map((issue) => issue.code);
    expect(await errorsOf('sms')).not.toContain('hubspot_channel_unavailable');
    expect(await errorsOf('whatsapp')).toContain('hubspot_channel_unavailable');
    // A workspace without HubSpot cannot send SMS at all.
    expect(await errorsOf('sms', bravo)).toContain('hubspot_channel_unavailable');
  });

  it('turns instant delivery on only with the app secret, sealed and never returned', async () => {
    const { acme, connection, setWebhooks, rowOf } = await connected();
    await expect(setWebhooks({ webhooks: true })).rejects.toMatchObject({
      message: INTEGRATION_COPY.hubspot.appSecretNeeded,
    });
    const on = await setWebhooks({ webhooks: true, appSecret: SECRET });
    expect(on).toMatchObject({ webhooks: true, lastWebhookAt: null });
    expect(JSON.stringify(on)).not.toContain(SECRET);
    const row = await rowOf();
    expect(row?.webhookSecretEnc).toMatch(/^cv1\./);
    expect(
      await vault.decrypt(
        { orgId: acme.orgId, purpose: hubspotWebhookSecretPurpose(connection.id) },
        row?.webhookSecretEnc ?? '',
      ),
    ).toBe(SECRET);
    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'integration.updated')),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        summary: 'HubSpot account “HubSpot”: instant delivery turned on',
        payload: { kind: 'hubspot', changed: ['webhooks'] },
      }),
    ]);
    expect(JSON.stringify(entries)).not.toContain(SECRET);

    // Turning it off deletes the stored secret.
    expect(await setWebhooks({ webhooks: false })).toMatchObject({ webhooks: false });
    expect((await rowOf())?.webhookSecretEnc).toBeNull();
  });

  it('checks HubSpot’s signature and queues one sync job per thread and ticket', async () => {
    const { acme, connection, setWebhooks, rowOf } = await connected();
    await setWebhooks({ webhooks: true, appSecret: SECRET });
    const uri = `https://hooks.weir.example/v1/hooks/hubspot/${connection.id}`;
    const now = new Date(at('10:10:00'));
    const portal = Number(PORTAL);
    const raw = new TextEncoder().encode(
      JSON.stringify([
        { subscriptionType: 'conversation.newMessage', portalId: portal, objectId: 88 },
        {
          subscriptionType: 'conversation.newMessage',
          portalId: portal,
          objectId: 88,
          messageType: 'MESSAGE',
        },
        {
          subscriptionType: 'conversation.newMessage',
          portalId: portal,
          objectId: 90,
          messageType: 'COMMENT',
        },
        { subscriptionType: 'ticket.creation', portalId: portal, objectId: 601 },
        { subscriptionType: 'conversation.newMessage', portalId: 999, objectId: 91 },
      ]),
    );
    const timestamp = String(now.getTime() - 30_000);
    const signature = hubspotSignatureV3(SECRET, 'POST', uri, raw, timestamp);
    const queue = recordingQueue();
    const receive = (over: Partial<Parameters<typeof receiveHubspotWebhook>[0]> = {}) =>
      receiveHubspotWebhook({
        connectionId: connection.id,
        method: 'POST',
        uris: [`https://api.weir.example/v1/hooks/hubspot/${connection.id}`, uri],
        rawBody: raw,
        signature,
        timestamp,
        now,
        vault,
        queue,
        ...over,
      });
    expect(await receive()).toEqual({ kind: 'accepted', threads: 1, tickets: 1 });
    const base = {
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      connectionId: connection.id,
    };
    expect(queue.sent).toEqual([
      { queue: QUEUE_NAMES.hubspotSync, data: { ...base, threadId: '88' } },
      { queue: QUEUE_NAMES.hubspotSync, data: { ...base, ticketId: '601' } },
    ]);
    expect((await rowOf())?.lastWebhookAt).toBe(now.toISOString());

    // Refused calls queue nothing.
    const forged = hubspotSignatureV3('another-secret-entirely', 'POST', uri, raw, timestamp);
    expect(await receive({ signature: forged })).toEqual({
      kind: 'unauthorized',
      reason: 'mismatch',
    });
    expect(await receive({ now: new Date(at('10:20:00')) })).toEqual({
      kind: 'unauthorized',
      reason: 'expired',
    });
    expect(await receive({ signature: undefined })).toEqual({
      kind: 'unauthorized',
      reason: 'missing',
    });
    expect(await receive({ connectionId: newId('hsc') })).toEqual({ kind: 'not_found' });
    expect(await receive({ connectionId: 'hsc_not-an-id' })).toEqual({ kind: 'not_found' });
    expect(queue.sent).toHaveLength(2);

    // With webhooks off the address answers as if it did not exist.
    await setWebhooks({ webhooks: false });
    expect(await receive()).toEqual({ kind: 'not_found' });
    expect(queue.sent).toHaveLength(2);
  });

  it('reads what a webhook named through the poller’s path, once, with attachment metadata', async () => {
    const { acme, connection, hub, poll, sync, eventsOf } = await connected();
    hub.state.threads = [
      {
        id: '88',
        inboxId: '7',
        latestMessageTimestamp: at('10:06:00'),
        associatedContactId: '501',
        originalChannelId: '1009',
        originalChannelAccountId: '57',
        status: 'OPEN',
      },
    ];
    hub.state.messages.set('88', [
      guestMessage('s1', at('10:06:00'), '', {
        channelId: '1009',
        channelAccountId: '57',
        senders: [
          {
            actorId: 'V-1',
            name: 'Sam Hart',
            deliveryIdentifier: { type: 'HS_PHONE_NUMBER', value: '+447700900123' },
          },
        ],
        attachments: [
          {
            type: 'FILE',
            fileId: '9001',
            name: 'leak.jpg',
            fileUsageType: 'IMAGE',
            url: 'https://files.hubspot.example/leak.jpg',
          },
          { type: 'QUICK_REPLIES', quickReplies: [{ label: 'Yes', value: 'yes' }] },
        ],
      }),
    ]);
    const job = {
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      connectionId: connection.id,
      threadId: '88',
    };
    expect(await sync(job)).toEqual({ status: 'done', messages: 1, tickets: 0 });
    // HubSpot delivers the call twice, then the slower poll reads the same message: one event.
    expect(await sync(job)).toEqual({ status: 'done', messages: 0, tickets: 0 });
    expect(await poll('10:07:00')).toMatchObject({ status: 'active', messages: 0 });
    const published = await eventsOf();
    expect(published.map((e) => [e.name, e.status])).toEqual([
      ['guest.message.received', 'accepted'],
    ]);
    expect(published[0]?.data).toEqual({
      conversationId: `hubspot-${PORTAL}-88`,
      channel: 'HubSpot SMS',
      guestName: 'Sam Hart',
      phone: '+447700900123',
      message: '',
      attachments: [
        {
          name: 'leak.jpg',
          type: 'image',
          fileId: '9001',
          url: 'https://files.hubspot.example/leak.jpg',
        },
      ],
    });

    // A new ticket a webhook named is published once.
    hub.state.tickets = [
      { id: '601', properties: { subject: 'Broken shower', createdate: at('10:06:30') } },
    ];
    const ticket = { ...job, threadId: undefined, ticketId: '601' };
    expect(await sync(ticket)).toEqual({ status: 'done', messages: 0, tickets: 1 });
    expect(await sync(ticket)).toEqual({ status: 'done', messages: 0, tickets: 0 });

    // Threads and tickets HubSpot no longer has, and malformed jobs, are skipped.
    const skipped = { status: 'skipped', messages: 0, tickets: 0 };
    expect(await sync({ ...job, threadId: '404' })).toEqual(skipped);
    expect(await sync({ ...ticket, ticketId: '404' })).toEqual(skipped);
    expect(await sync({ ...job, ticketId: '601' })).toEqual(skipped);
    expect(await eventsOf()).toHaveLength(2);
  });

  it('polls rate-limited messages again until each was accepted once, in order', async () => {
    const { hub, poll, eventsOf, rowOf, limitToOneAMinute, acceptedOf } = await connected();
    await limitToOneAMinute();
    const first = { id: '88', inboxId: '7', latestMessageTimestamp: at('10:02:00') };
    hub.state.threads = [first, { id: '89', inboxId: '7', latestMessageTimestamp: at('10:03:00') }];
    const messages = [
      guestMessage('m1', at('10:01:00'), 'one'),
      guestMessage('m2', at('10:02:00'), 'two'),
    ];
    hub.state.messages.set('88', messages);
    hub.state.messages.set('89', [guestMessage('g1', at('10:03:00'), 'other guest')]);

    // The poll stops at the first refused message and keeps its place.
    expect(await poll('10:05:00')).toEqual({
      status: 'active',
      messages: 1,
      tickets: 0,
      retryAfterSeconds: 60,
    });
    expect((await eventsOf()).map((e) => e.status).sort()).toEqual(['accepted', 'blocked']);
    expect(await rowOf()).toMatchObject({
      messagesAfter: CONNECTED.toISOString(),
      lastPolledAt: at('10:05:00'),
      lastError: null,
    });

    // A message that arrives meanwhile waits behind the refused one.
    messages.push(guestMessage('m3', at('10:05:10'), 'three'));
    first.latestMessageTimestamp = at('10:05:10');
    expect(await poll('10:06:05')).toMatchObject({
      messages: 1,
      retryAfterSeconds: expect.any(Number),
    });
    expect(await acceptedOf()).toEqual(['one', 'two']);
    expect(await poll('10:07:10')).toMatchObject({
      messages: 1,
      retryAfterSeconds: expect.any(Number),
    });
    expect((await rowOf())?.messagesAfter).toBe(CONNECTED.toISOString());

    // Nothing waits any more: the cursor moves on and no message is published again.
    expect(await poll('10:08:15')).toEqual({ status: 'active', messages: 1, tickets: 0 });
    expect((await rowOf())?.messagesAfter).toBe(at('10:05:10'));
    expect(await poll('10:09:20')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    expect(await acceptedOf()).toEqual(['one', 'two', 'three', 'other guest']);
  });

  it('asks for a rate-limited webhook job again and answers a repeated webhook once', async () => {
    const { hub, target, poll, sync, limitToOneAMinute, acceptedOf } = await connected();
    await limitToOneAMinute();
    hub.state.threads = [{ id: '88', inboxId: '7', latestMessageTimestamp: at('10:06:01') }];
    hub.state.messages.set('88', [
      guestMessage('m1', at('10:06:00'), 'one'),
      guestMessage('m2', at('10:06:01'), 'two'),
    ]);
    const job = { ...target, threadId: '88' };
    expect(await sync(job, '10:06:05')).toEqual({
      status: 'rate_limited',
      messages: 1,
      tickets: 0,
      retryAfterSeconds: 60,
    });
    // HubSpot calls again before there is room: still refused, and m1 is not published again.
    expect(await sync(job, '10:06:15')).toMatchObject({ status: 'rate_limited', messages: 0 });
    expect(await acceptedOf()).toEqual(['one']);

    expect(await sync(job, '10:07:10')).toEqual({ status: 'done', messages: 1, tickets: 0 });
    expect(await sync(job, '10:08:15')).toEqual({ status: 'done', messages: 0, tickets: 0 });
    expect(await poll('10:09:20')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    expect(await acceptedOf()).toEqual(['one', 'two']);
  });

  it('polls a rate-limited message when its webhook job never ran again (a restart)', async () => {
    const { hub, target, poll, sync, limitToOneAMinute, acceptedOf } = await connected();
    await limitToOneAMinute();
    hub.state.threads = [{ id: '88', inboxId: '7', latestMessageTimestamp: at('10:06:01') }];
    hub.state.messages.set('88', [
      guestMessage('m1', at('10:06:00'), 'one'),
      guestMessage('m2', at('10:06:01'), 'two'),
    ]);
    const job = { ...target, threadId: '88' };
    expect(await sync(job, '10:06:05')).toMatchObject({ status: 'rate_limited', messages: 1 });
    // Nothing but the database is left of the refusal.
    expect(await poll('10:11:00')).toEqual({ status: 'active', messages: 1, tickets: 0 });
    // The job that was queued again after all finds nothing to do.
    expect(await sync(job, '10:12:05')).toEqual({ status: 'done', messages: 0, tickets: 0 });
    expect(await acceptedOf()).toEqual(['one', 'two']);
  });

  it('leaves a rate-limited message to the person who answered the guest meanwhile', async () => {
    const { hub, target, poll, sync, rowOf, limitToOneAMinute, acceptedOf } = await connected();
    await limitToOneAMinute();
    const helped = { id: '89', inboxId: '7', latestMessageTimestamp: at('10:03:00') };
    hub.state.threads = [
      { id: '88', inboxId: '7', latestMessageTimestamp: at('10:02:00') },
      helped,
    ];
    hub.state.messages.set('88', [guestMessage('m1', at('10:02:00'), 'one')]);
    const thread = [guestMessage('g1', at('10:03:00'), 'help me')];
    hub.state.messages.set('89', thread);
    expect(await poll('10:05:00')).toMatchObject({ messages: 1, retryAfterSeconds: 60 });

    thread.push(
      {
        ...guestMessage('p1', at('10:05:20'), 'Hi, Alex here'),
        direction: 'OUTGOING',
        createdBy: 'A-12',
      },
      guestMessage('g2', at('10:05:40'), 'thank you'),
    );
    helped.latestMessageTimestamp = at('10:05:40');
    expect(await sync({ ...target, threadId: '89' }, '10:06:05')).toEqual({
      status: 'done',
      messages: 0,
      tickets: 0,
    });
    expect(await poll('10:07:10')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    expect((await rowOf())?.messagesAfter).toBe(at('10:05:40'));
    expect(await acceptedOf()).toEqual(['one']);
  });

  it('publishes a rate-limited ticket later, once, from a poll or a webhook job', async () => {
    const { hub, target, poll, sync, rowOf, limitToOneAMinute, acceptedOf } = await connected();
    await limitToOneAMinute();
    hub.state.tickets = [
      { id: '501', properties: { subject: 'Shower', createdate: at('10:01:00') } },
      { id: '502', properties: { subject: 'Heating', createdate: at('10:02:00') } },
      { id: '503', properties: { subject: 'Wi-Fi', createdate: at('10:03:00') } },
    ];
    expect(await poll('10:05:00')).toEqual({
      status: 'active',
      messages: 0,
      tickets: 1,
      retryAfterSeconds: 60,
    });
    expect((await rowOf())?.ticketsAfter).toBe(CONNECTED.toISOString());
    const job = { ...target, ticketId: '502' };
    expect(await sync(job, '10:05:10')).toMatchObject({ status: 'rate_limited', tickets: 0 });
    expect(await sync(job, '10:06:05')).toEqual({ status: 'done', messages: 0, tickets: 1 });
    // Well past the poll's overlap the last ticket is still picked up.
    expect(await poll('10:15:00')).toEqual({ status: 'active', messages: 0, tickets: 1 });
    expect((await rowOf())?.ticketsAfter).toBe(at('10:03:00'));
    expect(await poll('10:16:05')).toEqual({ status: 'active', messages: 0, tickets: 0 });
    expect(await acceptedOf()).toEqual(['Shower', 'Heating', 'Wi-Fi']);
  });

  it('does not publish what was blocked for a lasting reason again, or count it', async () => {
    const { hub, target, poll, sync, eventsOf } = await connected();
    hub.state.threads = [{ id: '88', inboxId: '7', latestMessageTimestamp: at('10:04:30') }];
    hub.state.messages.set('88', [guestMessage('m1', at('10:04:30'), 'one')]);
    hub.state.tickets = [
      { id: '501', properties: { subject: 'Shower', createdate: at('10:04:40') } },
    ];
    const invalid: Partial<GatewayDeps> = {
      checks: [
        ['Schema', async () => ({ ok: false, d: 'Not valid', reason: 'The payload is not valid' })],
      ],
    };
    const nothing = { status: 'active', messages: 0, tickets: 0 };
    expect(await poll('10:05:00', invalid)).toEqual(nothing);
    expect((await eventsOf()).map((e) => e.status)).toEqual(['blocked', 'blocked']);

    // Both are still inside the poll's overlap, and the gateway would now accept them.
    expect(await poll('10:05:20')).toEqual(nothing);
    const done = { status: 'done', messages: 0, tickets: 0 };
    expect(await sync({ ...target, threadId: '88' }, '10:05:25')).toEqual(done);
    expect(await sync({ ...target, ticketId: '501' }, '10:05:25')).toEqual(done);
    expect(await eventsOf()).toHaveLength(2);
  });
});

describe('Teams channels (D-219)', () => {
  const SIG = 'c2lnbmF0dXJlLW9ubHktaW4tdGhlLXVybA';
  const URL_ = `https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sig=${SIG}`;

  function fakeTeams(status = 202) {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const state = { status };
    const fetch: FetchLike = async (input, init) => {
      posts.push({ url: input, body: JSON.parse(String(init.body)) });
      return new Response('', { status: state.status });
    };
    return { posts, state, fetch };
  }

  const actionsOf = (body: Record<string, unknown>) =>
    (body.attachments as { content: { actions?: { url: string }[] } }[])[0]?.content.actions;

  it('seals the webhook URL, shows only its host and keeps the URL out of the ledger', async () => {
    const acme = await signUp();
    const created = await createTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Approvals channel', url: URL_ },
      { vault },
    );
    expect(created).toMatchObject({
      name: 'Approvals channel',
      urlHost: 'prod-01.westeurope.logic.azure.com',
      // D-275: new channels hear hand-offs too.
      kinds: ['approval_needed', 'approval_decided', 'approval_sla_breached', 'handoff_requested'],
      status: 'active',
    });
    expect(JSON.stringify(created)).not.toContain(SIG);
    expect(JSON.stringify(await listTeamsTargets(actorOf(acme), acme.workspaceId))).not.toContain(
      SIG,
    );
    const ledger = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.workspaceId, acme.workspaceId)),
    );
    expect(ledger.map((e) => e.type)).toContain('integration.connected');
    expect(JSON.stringify(ledger)).not.toContain(SIG);

    await expect(
      createTeamsTarget(
        actorOf(acme),
        acme.workspaceId,
        { name: 'Elsewhere', url: 'https://example.com/hook' },
        { vault },
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      createTeamsTarget(
        actorOf(acme, 'builder'),
        acme.workspaceId,
        { name: 'Approvals channel', url: URL_ },
        { vault },
      ),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('sends a test card with a link to the inbox and records refusals', async () => {
    const acme = await signUp();
    const target = await createTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Approvals channel', url: URL_ },
      { vault },
    );
    const teams = fakeTeams();
    const sent = await sendTeamsTestCard(actorOf(acme), acme.workspaceId, target.id, {
      vault,
      fetch: teams.fetch,
      consoleUrl: 'https://app.weir.example/',
      now: () => new Date(at('10:00:00')),
    });
    expect(sent).toMatchObject({ lastDeliveredAt: at('10:00:00'), lastError: null });
    expect(teams.posts[0]?.url).toBe(URL_);
    expect(actionsOf(teams.posts[0]?.body ?? {})?.[0]?.url).toMatch(
      new RegExp(`^https://app\\.weir\\.example/[^/]+/${acme.workspaceId}/approvals$`),
    );

    teams.state.status = 400;
    await expect(
      sendTeamsTestCard(actorOf(acme), acme.workspaceId, target.id, {
        vault,
        fetch: teams.fetch,
      }),
    ).rejects.toMatchObject({ message: INTEGRATION_COPY.teams.refused(400) });
    const [view] = await listTeamsTargets(actorOf(acme), acme.workspaceId);
    expect(view?.lastError).toBe(INTEGRATION_COPY.teams.refused(400));
  });

  it('delivers queued cards, skips paused channels and retries only what can succeed later', async () => {
    const acme = await signUp();
    const target = await createTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Approvals channel', url: URL_, kinds: ['approval_needed'] },
      { vault },
    );
    const approvalId = newId('apr');
    const job = (kind: string) => ({
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      targetId: target.id,
      notice: {
        kind,
        title: 'Approval needed: Refund needs Finance approval',
        body: 'Refund · due in 4 hours',
        href: `approvals?approval=${approvalId}`,
      },
    });
    const teams = fakeTeams();
    const deps = { vault, fetch: teams.fetch, consoleUrl: 'https://app.weir.example' };
    expect(await deliverTeamsNotification(job('approval_needed'), deps)).toBe('delivered');
    expect(actionsOf(teams.posts[0]?.body ?? {})?.[0]?.url).toMatch(
      new RegExp(`/${acme.workspaceId}/approvals\\?approval=${approvalId}$`),
    );
    // A kind the channel does not hear, and a malformed job, are skipped without a post.
    expect(await deliverTeamsNotification(job('run_failed'), deps)).toBe('skipped');
    expect(await deliverTeamsNotification({ nope: true }, deps)).toBe('skipped');
    expect(teams.posts).toHaveLength(1);

    teams.state.status = 503;
    await expect(deliverTeamsNotification(job('approval_needed'), deps)).rejects.toMatchObject({
      retryable: true,
    });
    teams.state.status = 404;
    expect(await deliverTeamsNotification(job('approval_needed'), deps)).toBe('refused');

    await updateTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      target.id,
      { status: 'paused' },
      {
        vault,
      },
    );
    const before = teams.posts.length;
    expect(await deliverTeamsNotification(job('approval_needed'), deps)).toBe('skipped');
    expect(teams.posts).toHaveLength(before);
  });

  it('queues one card per active channel that hears the notice, in the producer transaction', async () => {
    const acme = await signUp();
    const hears = await createTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Approvals channel', url: URL_ },
      { vault },
    );
    await createTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Failures channel', url: URL_, kinds: ['run_failed'] },
      { vault },
    );
    const paused = await createTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Paused channel', url: URL_ },
      { vault },
    );
    await updateTeamsTarget(
      actorOf(acme),
      acme.workspaceId,
      paused.id,
      { status: 'paused' },
      {
        vault,
      },
    );
    const queue = recordingQueue();
    const notifier = createNotifier([teamsChannel(queue)]);
    const approvalId = newId('apr');
    await withTenant(tenantOf(acme), (tx) =>
      notifier.notify(tx, tenantOf(acme), {
        workspaceId: acme.workspaceId,
        now: new Date(at('10:00:00')),
        notice: {
          kind: 'approval_decided',
          approvalId,
          title: 'Refund needs Finance approval',
          flowName: 'Refund',
          decision: 'approved',
          decidedBy: 'Morgan West',
          test: false,
        },
      }),
    );
    expect(queue.sent).toEqual([
      {
        queue: QUEUE_NAMES.notificationTeams,
        data: {
          orgId: acme.orgId,
          workspaceId: acme.workspaceId,
          targetId: hears.id,
          notice: {
            kind: 'approval_decided',
            title: 'Approved: Refund needs Finance approval',
            body: 'Refund · by Morgan West',
            href: `approvals?approval=${approvalId}`,
          },
        },
      },
    ]);
    // The bell has no recipients for decisions: nothing stored in-app.
    const bell = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ kind: schema.notifications.kind })
        .from(schema.notifications)
        .where(eq(schema.notifications.workspaceId, acme.workspaceId)),
    );
    expect(bell.map((n) => n.kind)).not.toContain('approval_decided');
    const rows = await withTenant(tenantOf(acme), (tx) =>
      tx.select({ id: notificationTargets.id }).from(notificationTargets),
    );
    expect(rows).toHaveLength(3);
  });
});
