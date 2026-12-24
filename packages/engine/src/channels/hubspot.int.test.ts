// The HubSpot channel adapter against the real migrations and roles (D-218, D-106, D-32): a reply
// goes into the conversation's HubSpot thread once per side-effect key, a reply an earlier attempt
// already posted is adopted, test runs send nothing, and a paused connection sends nothing. HubSpot
// is a fake behind an injected fetch.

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
import { hubspotTokenPurpose, INTEGRATION_COPY } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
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
import type { ChannelMessage } from './types';

const TOKEN = 'pat-eu1-0000-test-token';
const PORTAL = '20000002';
const THREAD = '88';
const CONVERSATION = `hubspot-${PORTAL}-${THREAD}`;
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

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** One HubSpot thread: a guest email, then whatever is posted. */
function fakeHubspot() {
  const state = {
    status: 200,
    messages: [
      {
        id: 'g1',
        type: 'MESSAGE',
        direction: 'INCOMING',
        createdAt: '2026-12-08T10:01:00.000Z',
        createdBy: 'V-1',
        text: 'Can I check in early?',
        subject: 'Arrival',
        channelId: '1002',
        channelAccountId: '55',
        senders: [
          {
            actorId: 'E-sam@weir.example',
            name: 'Sam Hart',
            deliveryIdentifier: { type: 'HS_EMAIL_ADDRESS', value: 'sam@weir.example' },
          },
        ],
      },
    ] as Record<string, unknown>[],
    posted: [] as Record<string, unknown>[],
  };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) return json(401, {});
    if (state.status !== 200) return json(state.status, {});
    if (url.pathname !== `/conversations/v3/conversations/threads/${THREAD}/messages`) {
      return json(404, {});
    }
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const id = `sent-${state.posted.length + 1}`;
      state.posted.push(body);
      state.messages.push({
        id,
        type: 'MESSAGE',
        direction: 'OUTGOING',
        createdAt: clock.now().toISOString(),
        createdBy: body.senderActorId,
        text: body.text,
      });
      return json(200, { id });
    }
    return json(200, { results: state.messages });
  };
  return { state, fetch };
}

/** A tenant with a HubSpot connection and a guest message it published (the poller's shape). */
async function connected(status: 'active' | 'paused' = 'active') {
  const t: Tenant = await makeTenant();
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
      status,
      messagesAfter: '2026-12-08T10:00:00.000Z',
      ticketsAfter: '2026-12-08T10:00:00.000Z',
    }),
  );
  await publish(
    t.ctx,
    {
      workspaceId: t.ws,
      name: 'guest.message.received',
      data: { conversationId: CONVERSATION, message: 'Can I check in early?' },
      source: { kind: 'channel', id, label: 'Guest help desk' },
      principal: {
        kind: 'integration',
        integration: 'hubspot',
        connectionId: id,
        workspaceId: t.ws,
      },
      idempotencyBasis: { kind: 'channel', conversationId: CONVERSATION, clientMessageId: 'g1' },
      meta: { conversationId: CONVERSATION },
    },
    { clock, router: createFlowRouter({ queue: new FakeQueue(clock) }) },
  );
  // The reply a message step of this run sends (a stored reply names its run and step).
  await publishFlow(t, linearFlow([{ id: 'reply' }]));
  const [runId] = await trigger(t, clock, new FakeQueue(clock));
  if (!runId) throw new Error('no run');
  return { t: { ...t, runId }, id };
}

function reply(t: Tenant & { runId: RunId }, patch: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    tenant: { orgId: t.orgId, workspaceId: t.ws },
    to: CONVERSATION,
    text: 'Yes, from 12:00.',
    idempotencyKey: `${t.runId}:reply:1`,
    runId: t.runId,
    nodeId: 'reply',
    test: false,
    now: clock.now(),
    signal: new AbortController().signal,
    ...patch,
  };
}

const rowsOf = (t: Tenant) => withTenant(t.ctx, (tx) => tx.select().from(conversationMessages));

describe('HubSpot channel adapter (D-218)', () => {
  it('replies in the thread as the reply-as user, on the guest’s channel, once per key', async () => {
    const { t } = await connected();
    const hub = fakeHubspot();
    const adapter = createHubspotAdapter({ vault, fetch: hub.fetch });
    const first = await adapter.send(reply(t));
    expect(first.duplicate).toBe(false);
    expect(hub.state.posted).toEqual([
      expect.objectContaining({
        type: 'MESSAGE',
        text: 'Yes, from 12:00.',
        senderActorId: 'A-900',
        channelId: '1002',
        channelAccountId: '55',
        subject: 'Re: Arrival',
        recipients: [
          expect.objectContaining({
            deliveryIdentifiers: [{ type: 'HS_EMAIL_ADDRESS', value: 'sam@weir.example' }],
          }),
        ],
      }),
    ]);
    const rows = await rowsOf(t);
    expect(rows).toEqual([
      expect.objectContaining({
        id: first.messageId,
        channel: 'hubspot',
        direction: 'outbound',
        conversationId: CONVERSATION,
        externalId: 'sent-1',
      }),
    ]);
    // The same key again: nothing is posted.
    const again = await adapter.send(reply(t));
    expect(again).toEqual({ messageId: first.messageId, duplicate: true });
    expect(hub.state.posted).toHaveLength(1);
  });

  it('adopts a reply an interrupted attempt already posted instead of posting it twice', async () => {
    const { t } = await connected();
    const hub = fakeHubspot();
    const message = reply(t);
    // The earlier attempt stored its row and posted, then stopped before recording HubSpot's ID.
    await withTenant(t.ctx, (tx) =>
      tx.insert(conversationMessages).values({
        id: newId('msg'),
        orgId: t.orgId,
        workspaceId: t.ws,
        conversationId: CONVERSATION,
        channel: 'hubspot',
        direction: 'outbound',
        body: message.text,
        runId: message.runId ?? null,
        nodeId: message.nodeId ?? null,
        idempotencyKey: message.idempotencyKey,
        test: false,
        sentAt: '2026-12-08T10:04:00.000Z',
      }),
    );
    hub.state.messages.push({
      id: 'posted-earlier',
      type: 'MESSAGE',
      direction: 'OUTGOING',
      createdAt: '2026-12-08T10:04:01.000Z',
      createdBy: 'A-900',
      text: message.text,
    });
    const result = await createHubspotAdapter({ vault, fetch: hub.fetch }).send(message);
    expect(result.duplicate).toBe(true);
    expect(hub.state.posted).toEqual([]);
    expect((await rowsOf(t))[0]?.externalId).toBe('posted-earlier');
  });

  it('stores test-run replies without sending them (D-32)', async () => {
    const { t } = await connected();
    const hub = fakeHubspot();
    const result = await createHubspotAdapter({ vault, fetch: hub.fetch }).send(
      reply(t, { test: true }),
    );
    expect(result.duplicate).toBe(false);
    expect(hub.state.posted).toEqual([]);
    expect(await rowsOf(t)).toEqual([expect.objectContaining({ test: true, externalId: null })]);
  });

  it('sends nothing for a paused connection and names HubSpot’s refusals', async () => {
    const paused = await connected('paused');
    const hub = fakeHubspot();
    await expect(
      createHubspotAdapter({ vault, fetch: hub.fetch }).send(reply(paused.t)),
    ).rejects.toMatchObject({ message: HUBSPOT_CHANNEL_COPY.paused, retryable: false });
    expect(await rowsOf(paused.t)).toEqual([]);

    const { t } = await connected();
    hub.state.status = 503;
    await expect(
      createHubspotAdapter({ vault, fetch: hub.fetch }).send(reply(t)),
    ).rejects.toMatchObject({ message: HUBSPOT_CHANNEL_COPY.unavailable, retryable: true });
    hub.state.status = 401;
    await expect(
      createHubspotAdapter({ vault, fetch: hub.fetch }).send(
        reply(t, { idempotencyKey: `${t.runId}:reply:2` }),
      ),
    ).rejects.toMatchObject({ message: INTEGRATION_COPY.hubspot.tokenRefused, retryable: false });
    expect(hub.state.posted).toEqual([]);
  });

  it('refuses a conversation no HubSpot connection of the workspace owns', async () => {
    const { t, id } = await connected();
    await withTenant(t.ctx, (tx) =>
      tx.delete(hubspotConnections).where(eq(hubspotConnections.id, id)),
    );
    await expect(
      createHubspotAdapter({ vault, fetch: fakeHubspot().fetch }).send(reply(t)),
    ).rejects.toMatchObject({ message: HUBSPOT_CHANNEL_COPY.removed, retryable: false });
  });
});
