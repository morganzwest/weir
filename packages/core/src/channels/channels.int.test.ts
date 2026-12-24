// The web chat channel and the Playground against the real migrations, roles, RLS and gateway
// (T3.10, SPEC FR-46, FR-113, SEC-01, SEC-03, SEC-08, D-06, D-78, D-124): creating a channel,
// signed deliveries (signature, tolerance, replay), conversation ownership and correlation, the
// replies poll, Playground sends as the signed-in person and the Playground log.

import { randomBytes, randomUUID } from 'node:crypto';
import {
  type AgentId,
  agentSubscriptions,
  agents,
  agentTurns,
  closeDatabase,
  configureDatabase,
  conversationMessages,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  webhooks,
  withTenant,
} from '@weir/db';
import { Conflict, Forbidden, signUpSchema, ValidationFailed } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  getPlaygroundConversation,
  getPlaygroundReplyDrafts,
  type PlaygroundUser,
  sendPlaygroundMessage,
} from './playground';
import { STREAM_DISCARDED_COPY } from './playground-log';
import { signWebhookBody } from './signature';
import {
  authenticateWebhookDelivery,
  createWebchatChannel,
  listWebchatReplies,
  receiveWebchatMessage,
} from './webchat';

const { events, ledgerEntries } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `channels${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function personOf(created: SignUpCreated, role = 'owner'): PlaygroundUser & { tenant: TenantCtx } {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    workspace: { id: created.workspaceId },
    role,
    user: { id: created.userId },
  };
}

async function addAgent(created: SignUpCreated, status: 'active' | 'paused' = 'active') {
  const id = newId('ag');
  await withTenant(personOf(created).tenant, async (tx) => {
    await tx.insert(agents).values({
      id,
      orgId: created.orgId,
      workspaceId: created.workspaceId,
      name: `Guest Experience ${id.slice(-4)}`,
      purpose: 'Guests',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      systemPrompt: 'You are the guest agent.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 1000,
      status,
    });
    await tx.insert(agentSubscriptions).values({
      agentId: id,
      eventName: 'guest.message.received',
      orgId: created.orgId,
      workspaceId: created.workspaceId,
    });
  });
  return id;
}

const guest = { name: 'Amelia Hart', reservationId: 'AA-24811', unit: 'Shoreditch 4.12' };

describe('web chat channel and Playground', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  let secret: string;
  let agentId: AgentId;

  const deliver = async (
    body: object,
    opts: { secret?: string; at?: Date; slug?: string } = {},
  ) => {
    const raw = JSON.stringify(body);
    const now = clock.now();
    const at = opts.at ?? now;
    const auth = await authenticateWebhookDelivery({
      workspaceId: acme.workspaceId,
      slug: opts.slug ?? 'website-chat',
      header: signWebhookBody(opts.secret ?? secret, raw, Math.floor(at.getTime() / 1000)),
      rawBody: raw,
      now,
      vault,
    });
    if (auth.kind !== 'ok') return { auth };
    return {
      auth,
      received: await receiveWebchatMessage(auth.webhook, JSON.parse(raw), { clock }),
    };
  };

  const inbound = (conversationId: string, messageId: string, message = 'Hello') => ({
    messageId,
    conversationId,
    message,
    guest,
  });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
    agentId = await addAgent(acme);
    const created = await createWebchatChannel(
      personOf(acme),
      acme.workspaceId,
      { name: 'Website chat', slug: 'website-chat' },
      { vault },
    );
    secret = created.secret;
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('createWebchatChannel', () => {
    it('seals the secret, returns it once and writes webhook.created without it', async () => {
      expect(secret).toMatch(/^whsec_/);
      const entries = await withTenant(personOf(acme).tenant, (tx) =>
        tx
          .select({ summary: ledgerEntries.summary, payload: ledgerEntries.payload })
          .from(ledgerEntries)
          .where(eq(ledgerEntries.type, 'webhook.created')),
      );
      expect(entries).toEqual([
        {
          summary: 'Website chat web chat channel created',
          payload: {
            slug: 'website-chat',
            eventName: 'guest.message.received',
            channel: 'webchat',
          },
        },
      ]);
      expect(JSON.stringify(entries)).not.toContain(secret);
    });

    it('is for owners and admins only, and slugs are unique per workspace', async () => {
      await expect(
        createWebchatChannel(
          personOf(acme, 'builder'),
          acme.workspaceId,
          { name: 'Chat', slug: 'chat' },
          { vault },
        ),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(
        createWebchatChannel(
          personOf(acme),
          acme.workspaceId,
          { name: 'Again', slug: 'website-chat' },
          { vault },
        ),
      ).rejects.toBeInstanceOf(ValidationFailed);
    });
  });

  describe('signed deliveries', () => {
    it('publishes a guest message as the channel, counts it and keeps one correlation per conversation', async () => {
      clock.advance(1_000);
      const first = await deliver(
        inbound('web-conv-0001', 'm-1', 'Can we check in early at 12:30?'),
      );
      expect(first.received?.result.accepted).toBe(true);
      const event = first.received?.result.event;
      expect(event).toMatchObject({
        name: 'guest.message.received',
        source: { kind: 'channel', label: 'Website chat' },
        data: {
          conversationId: 'web-conv-0001',
          channel: 'Web chat',
          guestName: 'Amelia Hart',
          reservationId: 'AA-24811',
          unit: 'Shoreditch 4.12',
          message: 'Can we check in early at 12:30?',
        },
        meta: { conversationId: 'web-conv-0001' },
        // D-130: the source is part of the derived key.
        idempotencyKey: expect.stringMatching(/^drv:channel:whk_[0-9a-z]{26}:web-conv-0001:m-1$/),
      });
      expect(event?.checks[0]).toMatchObject({
        k: 'Authentication',
        ok: true,
        d: 'Signed channel webhook',
      });
      // The subscribed agent gets a turn (FR-23).
      expect(first.received?.result.routed.turnIds).toHaveLength(1);

      clock.advance(1_000);
      const second = await deliver(inbound('web-conv-0001', 'm-2'));
      expect(second.received?.result.event.correlationId).toBe(event?.correlationId);
      const [row] = await withTenant(personOf(acme).tenant, (tx) =>
        tx.select({ n: webhooks.receivedCount }).from(webhooks),
      );
      expect(row?.n).toBe(2);
    });

    it('lets only one source own a conversation when two first messages race', async () => {
      const second = await createWebchatChannel(
        personOf(acme),
        acme.workspaceId,
        { name: 'Second chat', slug: 'second-chat' },
        { vault },
      );
      clock.advance(1_000);
      for (const round of [1, 2, 3]) {
        const conversationId = `race-conv-000${round}`;
        const outcomes = await Promise.allSettled([
          deliver(inbound(conversationId, 'm-1')),
          deliver(inbound(conversationId, 'm-1'), { secret: second.secret, slug: 'second-chat' }),
          sendPlaygroundMessage(
            personOf(acme),
            agentId,
            { conversationId, clientMessageId: randomUUID(), message: 'Hi', guest },
            { clock },
          ),
        ]);
        expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        for (const o of outcomes) {
          if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(Conflict);
        }
        const stored = await withTenant(personOf(acme).tenant, (tx) =>
          tx
            .select({ id: events.id })
            .from(events)
            .where(sql`${events.meta}->>'conversationId' = ${conversationId}`),
        );
        expect(stored).toHaveLength(1);
      }
    });

    it('refuses wrong, stale and missing signatures without storing anything', async () => {
      const before = await withTenant(personOf(acme).tenant, (tx) =>
        tx.select({ id: events.id }).from(events),
      );
      expect(
        (await deliver(inbound('web-conv-0002', 'x'), { secret: 'whsec_wrong' })).auth,
      ).toMatchObject({
        kind: 'unauthorized',
        reason: 'mismatch',
      });
      const stale = new Date(clock.now().getTime() - 301_000);
      expect((await deliver(inbound('web-conv-0002', 'x'), { at: stale })).auth).toMatchObject({
        kind: 'unauthorized',
        reason: 'expired',
      });
      expect((await deliver(inbound('web-conv-0002', 'x'), { slug: 'nope' })).auth).toEqual({
        kind: 'not_found',
      });
      const after = await withTenant(personOf(acme).tenant, (tx) =>
        tx.select({ id: events.id }).from(events),
      );
      expect(after).toHaveLength(before.length);
    });

    it('treats a replayed delivery inside the window as a duplicate of the original (D-06)', async () => {
      clock.advance(1_000);
      const original = await deliver(inbound('web-conv-0003', 'm-1'));
      clock.advance(1_000);
      const replay = await deliver(inbound('web-conv-0003', 'm-1'));
      expect(replay.received?.result.accepted).toBe(false);
      expect(replay.received?.result.duplicateOf).toBe(original.received?.result.event.id);
    });

    it('validates the body', async () => {
      const auth = await deliver(inbound('web-conv-0004', 'm-1'));
      if (auth.auth.kind !== 'ok') throw new Error('expected a verified endpoint');
      await expect(
        receiveWebchatMessage(auth.auth.webhook, {
          messageId: 'm',
          conversationId: 'short',
          message: '',
        }),
      ).rejects.toBeInstanceOf(ValidationFailed);
    });

    it('returns only the replies of conversations the endpoint started, after a cursor', async () => {
      const auth = await deliver(inbound('web-conv-0005', 'm-1'));
      if (auth.auth.kind !== 'ok') throw new Error('expected a verified endpoint');
      const tenant = personOf(acme).tenant;
      const [turn] = await withTenant(tenant, (tx) =>
        tx
          .select({ id: agentTurns.id })
          .from(agentTurns)
          .where(eq(agentTurns.conversationId, 'web-conv-0005')),
      );
      if (!turn) throw new Error('expected a queued turn');
      const ids = [newId('msg'), newId('msg')];
      await withTenant(tenant, (tx) =>
        tx.insert(conversationMessages).values(
          ids
            .map((id, i) => ({
              id,
              orgId: acme.orgId,
              workspaceId: acme.workspaceId,
              conversationId: 'web-conv-0005',
              channel: 'webchat' as const,
              direction: 'outbound' as const,
              body: `Reply ${i + 1}`,
              turnId: i === 0 ? turn.id : null,
              runId: null,
              idempotencyKey: i === 0 ? `turn:${turn.id}` : null,
              sentAt: `2026-12-05T11:00:0${i}.000Z`,
            }))
            .slice(0, 1),
        ),
      );
      const all = await listWebchatReplies(auth.auth.webhook, { conversationId: 'web-conv-0005' });
      expect(all.messages.map((m) => m.text)).toEqual(['Reply 1']);
      const after = await listWebchatReplies(auth.auth.webhook, {
        conversationId: 'web-conv-0005',
        after: ids[0],
      });
      expect(after.messages).toEqual([]);
      await expect(
        listWebchatReplies(auth.auth.webhook, { conversationId: 'never-started' }),
      ).rejects.toThrow('No conversation with that ID.');
    });
  });

  describe('replies written live (D-272)', () => {
    it('shows the widget a reply being written until its message is sent', async () => {
      const auth = await deliver(inbound('web-conv-0006', 'm-1'));
      if (auth.auth.kind !== 'ok') throw new Error('expected a verified endpoint');
      const tenant = personOf(acme).tenant;
      const [turn] = await withTenant(tenant, (tx) =>
        tx
          .update(agentTurns)
          .set({ status: 'running', streamText: 'Check-in is from', streamState: 'writing' })
          .where(eq(agentTurns.conversationId, 'web-conv-0006'))
          .returning({ id: agentTurns.id }),
      );
      if (!turn) throw new Error('expected a queued turn');
      const writing = await listWebchatReplies(auth.auth.webhook, {
        conversationId: 'web-conv-0006',
      });
      expect(writing).toEqual({
        messages: [],
        writing: [{ id: turn.id, text: 'Check-in is from' }],
      });

      // The message is sent before the turn settles: it replaces the reply being written.
      await withTenant(tenant, (tx) =>
        tx.insert(conversationMessages).values({
          id: newId('msg'),
          orgId: acme.orgId,
          workspaceId: acme.workspaceId,
          conversationId: 'web-conv-0006',
          channel: 'webchat',
          direction: 'outbound',
          body: 'Check-in is from 15:00.',
          turnId: turn.id,
          runId: null,
          idempotencyKey: `turn:${turn.id}`,
          sentAt: '2026-12-05T11:00:00.000Z',
        }),
      );
      const sent = await listWebchatReplies(auth.auth.webhook, { conversationId: 'web-conv-0006' });
      expect(sent.messages.map((m) => m.text)).toEqual(['Check-in is from 15:00.']);
      expect(sent.writing).toEqual([]);
    });

    it('lets the Playground read replies being written and notes a discarded one', async () => {
      clock.advance(1_000);
      const sent = await sendPlaygroundMessage(
        personOf(acme),
        agentId,
        { clientMessageId: randomUUID(), message: 'When is check-in?', guest },
        { clock },
      );
      const tenant = personOf(acme).tenant;
      const [turn] = await withTenant(tenant, (tx) =>
        tx
          .update(agentTurns)
          .set({ status: 'running', streamText: 'Hi Amelia, check-in', streamState: 'writing' })
          .where(eq(agentTurns.eventId, sent.event.id as never))
          .returning({ id: agentTurns.id }),
      );
      if (!turn) throw new Error('expected a turn');
      const drafts = await getPlaygroundReplyDrafts(personOf(acme, 'viewer'), sent.conversationId);
      expect(drafts.drafts).toEqual([
        {
          turnId: turn.id,
          agentName: expect.stringMatching(/^Guest Experience/),
          text: 'Hi Amelia, check-in',
        },
      ]);
      expect(await getPlaygroundReplyDrafts(personOf(bravo), sent.conversationId)).toEqual({
        drafts: [],
      });
      expect(await getPlaygroundReplyDrafts(personOf(acme), 'not a conversation')).toEqual({
        drafts: [],
      });

      await withTenant(tenant, (tx) =>
        tx
          .update(agentTurns)
          .set({
            status: 'completed',
            action: 'failed',
            reason: 'Anthropic is unavailable right now. Try again in a moment.',
            reply: "Sorry, I can't reply right now. Please try again in a few minutes.",
            streamText: null,
            streamState: 'discarded',
            startedAt: clock.now().toISOString(),
            endedAt: clock.now().toISOString(),
          })
          .where(eq(agentTurns.id, turn.id)),
      );
      expect((await getPlaygroundReplyDrafts(personOf(acme), sent.conversationId)).drafts).toEqual(
        [],
      );
      const log = await getPlaygroundConversation(personOf(acme), sent.conversationId);
      expect(log.items.map((i) => i.text)).toContain(STREAM_DISCARDED_COPY);
    });
  });

  describe('Playground', () => {
    it('sends as an email with its subject, or as another channel (D-222)', async () => {
      clock.advance(1_000);
      const email = await sendPlaygroundMessage(
        personOf(acme),
        agentId,
        {
          clientMessageId: randomUUID(),
          message: 'Can we arrive late?',
          guest,
          channel: 'email',
          subject: 'Arrival on Friday',
        },
        { clock },
      );
      const sms = await sendPlaygroundMessage(
        personOf(acme),
        agentId,
        {
          clientMessageId: randomUUID(),
          message: 'Late arrival',
          guest,
          channel: 'sms',
          subject: 'Ignored',
        },
        { clock },
      );
      const rows = await withTenant(personOf(acme).tenant, (tx) =>
        tx
          .select({ id: events.id, data: events.data })
          .from(events)
          .where(inArray(events.id, [email.event.id, sms.event.id] as never[])),
      );
      const dataOf = (id: string) => rows.find((r) => r.id === id)?.data;
      expect(dataOf(email.event.id)).toMatchObject({
        channel: 'Email',
        subject: 'Arrival on Friday',
      });
      expect(dataOf(sms.event.id)).toMatchObject({ channel: 'SMS' });
      expect(dataOf(sms.event.id)).not.toHaveProperty('subject');
    });

    it('sends as the signed-in person on a channel source and shows the message with typing', async () => {
      clock.advance(1_000);
      const sent = await sendPlaygroundMessage(
        personOf(acme),
        agentId,
        { clientMessageId: randomUUID(), message: 'Can we check in early at 12:30?', guest },
        { clock },
      );
      expect(sent.accepted).toBe(true);
      expect(sent.conversationId).toMatch(/^play-[A-Za-z0-9_-]{22}$/);
      const [event] = await withTenant(personOf(acme).tenant, (tx) =>
        tx
          .select()
          .from(events)
          .where(eq(events.id, sent.event.id as never)),
      );
      expect(event).toMatchObject({
        source: { kind: 'channel', id: acme.userId, label: 'Web chat (playground)' },
        meta: { conversationId: sent.conversationId },
      });
      expect(event?.checks[0]).toMatchObject({ d: 'Signed-in console user in the playground' });

      const log = await getPlaygroundConversation(personOf(acme, 'viewer'), sent.conversationId);
      expect(log.correlationId).toBe(sent.correlationId);
      expect(log.typing).toBe(true);
      expect(log.items).toEqual([
        expect.objectContaining({ kind: 'user', text: 'Can we check in early at 12:30?' }),
      ]);

      // The turn settles: the log shows its retrieval and reply, and stops typing.
      await withTenant(personOf(acme).tenant, (tx) =>
        tx
          .update(agentTurns)
          .set({
            status: 'completed',
            action: 'answered',
            startedAt: clock.now().toISOString(),
            endedAt: clock.now().toISOString(),
            retrieved: [
              {
                kind: 'chunk',
                chunkId: newId('chk'),
                sourceId: newId('ks'),
                title: 'Check-in policy §2.2',
                score: 0.8,
              },
            ],
            reply: 'Hi Amelia!',
            model: 'claude-sonnet-5-5',
            tokensIn: 100,
            tokensOut: 20,
          })
          .where(and(eq(agentTurns.eventId, sent.event.id as never))),
      );
      const settled = await getPlaygroundConversation(personOf(acme), sent.conversationId);
      expect(settled.typing).toBe(false);
      expect(settled.items.map((i) => i.text)).toEqual([
        'Can we check in early at 12:30?',
        'Retrieved 1 chunk: Check-in policy §2.2 (0.80)',
        'Hi Amelia!',
      ]);

      // The next message joins the same conversation and correlation; a double submit is one event.
      const clientMessageId = randomUUID();
      const next = {
        conversationId: sent.conversationId,
        clientMessageId,
        message: 'Thanks',
        guest,
      };
      clock.advance(1_000);
      const again = await sendPlaygroundMessage(personOf(acme), agentId, next, { clock });
      const twice = await sendPlaygroundMessage(personOf(acme), agentId, next, { clock });
      expect(again.correlationId).toBe(sent.correlationId);
      expect(twice.event.id).toBe(again.event.id);
      expect(twice.accepted).toBe(true);
    });

    it('shows the newest rows of a long conversation when the log is capped', async () => {
      const send = (message: string, conversationId?: string) => {
        clock.advance(1_000);
        return sendPlaygroundMessage(
          personOf(acme),
          agentId,
          {
            clientMessageId: randomUUID(),
            message,
            guest,
            ...(conversationId ? { conversationId } : {}),
          },
          { clock },
        );
      };
      const first = await send('First');
      await send('Second', first.conversationId);
      await send('Third', first.conversationId);
      const log = await getPlaygroundConversation(personOf(acme), first.conversationId, {
        rowLimit: 2,
      });
      expect(log.correlationId).toBe(first.correlationId);
      expect(log.items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual([
        'Second',
        'Third',
      ]);
    });

    it('refuses paused agents, viewers, other people’s conversations and other tenants', async () => {
      const paused = await addAgent(acme, 'paused');
      const message = { clientMessageId: randomUUID(), message: 'Hi', guest };
      await expect(
        sendPlaygroundMessage(personOf(acme), paused, message, { clock }),
      ).rejects.toThrow('Agent is paused');
      await expect(
        sendPlaygroundMessage(personOf(acme, 'viewer'), agentId, message, { clock }),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(
        sendPlaygroundMessage(
          personOf(acme),
          agentId,
          { ...message, conversationId: 'web-conv-0001' },
          { clock },
        ),
      ).rejects.toBeInstanceOf(Conflict);
      await expect(
        sendPlaygroundMessage(personOf(bravo), agentId, message, { clock }),
      ).rejects.toThrow('Agent not found.');
      const foreign = await getPlaygroundConversation(personOf(bravo), 'web-conv-0001');
      expect(foreign.items).toEqual([]);
    });
  });
});
