// The `handoff.deliver` worker against the real migrations (D-276): the guest's line once per
// hand-off on web chat, the HubSpot assignment and comment once each (a repeated job sends
// nothing), outages retried and refusals recorded with fixed copy. HubSpot is a fake behind an
// injected fetch; nothing leaves the machine.

import { randomBytes } from 'node:crypto';
import { type HandoffActor, saveHandoffSettings, signUpOwner } from '@weir/core';
import {
  closeDatabase,
  configureDatabase,
  conversationHandoffs,
  conversationMessages,
  type HandoffId,
  type HubspotConnectionId,
  hubspotConnections,
  type JobQueue,
  newId,
  runMigrations,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish, raiseHandoff } from '@weir/gateway';
import type { FetchLike } from '@weir/integrations';
import {
  HANDOFF_COPY,
  hubspotTokenPurpose,
  readHandoffDeliveries,
  signUpSchema,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliverHandoff, HandoffDeliveryRetry, skipPendingDeliveries } from './handoff-delivery';

const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const TOKEN = 'pat-eu1-0000-handoff-token';
const PORTAL = '20000002';
const NOW = new Date('2026-12-08T10:00:00.000Z');
const clock = { now: () => NOW };
const attempt = (lastAttempt = false) => ({ lastAttempt, signal: new AbortController().signal });

const quietQueue: JobQueue = {
  async send() {
    return '1';
  },
  async schedule() {
    return '1';
  },
  async cancelQueued() {
    return 0;
  },
};

interface Tenant {
  orgId: string;
  workspaceId: string;
  slug: string;
  tenant: TenantCtx;
  actor: HandoffActor;
  hscId: HubspotConnectionId;
}

let counter = 0;
async function setUp(): Promise<Tenant> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `handoff-delivery${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `Hand-off delivery ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  const tenant: TenantCtx = {
    orgId: result.orgId,
    workspaceIds: [result.workspaceId],
    userId: result.userId,
    actor: { kind: 'user', id: result.userId, label: 'Morgan West' },
  };
  const hscId = newId('hsc');
  const tokenEnc = await vault.encrypt(
    { orgId: result.orgId, purpose: hubspotTokenPurpose(hscId) },
    TOKEN,
  );
  await withTenant(tenant, (tx) =>
    tx.insert(hubspotConnections).values({
      id: hscId,
      orgId: result.orgId,
      workspaceId: result.workspaceId,
      name: 'Guest help desk',
      portalId: PORTAL,
      uiDomain: 'app-eu1.hubspot.com',
      tokenEnc,
      replyAsActor: 'A-900',
      replyAsName: 'Guest Team',
      messagesAfter: NOW.toISOString(),
      ticketsAfter: NOW.toISOString(),
    }),
  );
  const actor = { tenant, role: 'owner' };
  await saveHandoffSettings(actor, result.workspaceId, {
    bellRole: 'approver',
    teams: false,
    hubspot: true,
    hubspotComment: true,
    hubspotAssignees: [{ connectionId: hscId, actorId: 'A-55', name: 'Front desk' }],
  });
  return {
    orgId: result.orgId,
    workspaceId: result.workspaceId,
    slug: result.slug,
    tenant,
    actor,
    hscId,
  };
}

/** A guest message from the HubSpot account, so the thread belongs to it (D-124). */
async function guestMessage(t: Tenant, conversationId: string): Promise<void> {
  await publish(
    t.tenant,
    {
      workspaceId: t.workspaceId as never,
      name: 'guest.message.received',
      data: { conversationId, message: 'Can I get a refund?' },
      source: { kind: 'channel', id: t.hscId, label: 'Guest help desk' },
      principal: {
        kind: 'integration',
        integration: 'hubspot',
        connectionId: t.hscId,
        workspaceId: t.workspaceId as never,
      },
      meta: { conversationId },
    },
    { clock, router: createFlowRouter({ queue: quietQueue }) },
  );
}

async function raise(t: Tenant, conversationId: string, guestTold: boolean): Promise<HandoffId> {
  const result = await withTenant(t.tenant, (tx) =>
    raiseHandoff(
      tx,
      t.tenant,
      {
        workspaceId: t.workspaceId as never,
        trigger: 'contract',
        actor: { kind: 'agent', id: 'concierge', label: 'Concierge' },
        reason: 'Refund request',
        summary: 'Wants money back for one night.',
        conversationId,
        sourceKey: `test:${conversationId}`,
        guestTold,
        now: NOW,
      },
      { queue: quietQueue },
    ),
  );
  if (result.kind === 'skipped') throw new Error('nothing raised');
  return result.id;
}

async function deliveriesOf(t: Tenant, id: HandoffId) {
  const [row] = await withTenant(t.tenant, (tx) =>
    tx
      .select({ deliveries: conversationHandoffs.deliveries })
      .from(conversationHandoffs)
      .where(eq(conversationHandoffs.id, id)),
  );
  return readHandoffDeliveries(row?.deliveries);
}

function fakeHubspot(status = 200) {
  const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method: init.method ?? 'GET', path: url.pathname, body });
    if (new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) {
      return new Response('{}', { status: 401 });
    }
    if (status !== 200) {
      return new Response(
        JSON.stringify(
          status === 403
            ? { errors: [{ context: { requiredScopes: ['conversations.write'] } }] }
            : {},
        ),
        { status, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ id: `m${calls.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch, calls };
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

describe('handoff.deliver (D-276)', () => {
  it('assigns the HubSpot thread and comments once each', async () => {
    const t = await setUp();
    const conversationId = `hubspot-${PORTAL}-777`;
    await guestMessage(t, conversationId);
    const id = await raise(t, conversationId, true);
    expect(await deliveriesOf(t, id)).toMatchObject({
      guest: { state: 'skipped' },
      hubspot: { state: 'pending' },
    });

    const hub = fakeHubspot();
    const deps = {
      clock,
      vault,
      hubspot: { fetch: hub.fetch },
      consoleUrl: 'https://app.weir.test',
    };
    const job = { orgId: t.orgId, workspaceId: t.workspaceId, handoffId: id, part: 'hubspot' };
    expect(await deliverHandoff(job, deps, attempt())).toBe('sent');
    expect(hub.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /conversations/v3/conversations/threads/777/assignee',
      'POST /conversations/v3/conversations/threads/777/messages',
    ]);
    expect(hub.calls[0]?.body).toEqual({ actorId: 'A-55' });
    const comment = hub.calls[1]?.body ?? {};
    expect(comment).toMatchObject({ type: 'COMMENT', senderActorId: 'A-900' });
    expect(String(comment.text)).toContain('Reason: Refund request');
    expect(String(comment.text)).toContain(
      `Open in Weir: https://app.weir.test/${t.slug}/${t.workspaceId}/handoffs?handoff=${id}`,
    );
    expect(await deliveriesOf(t, id)).toMatchObject({
      hubspot: { state: 'sent', done: ['assigned', 'commented'] },
    });

    // A repeated job sends nothing.
    expect(await deliverHandoff(job, deps, attempt())).toBe('skipped');
    expect(hub.calls).toHaveLength(2);
  });

  it('retries an outage, gives up on the last attempt and records a refusal', async () => {
    const t = await setUp();
    const down = fakeHubspot(503);
    const deps = { clock, vault, hubspot: { fetch: down.fetch } };
    const outage = `hubspot-${PORTAL}-801`;
    await guestMessage(t, outage);
    const first = await raise(t, outage, true);
    const job = { orgId: t.orgId, workspaceId: t.workspaceId, handoffId: first, part: 'hubspot' };
    await expect(deliverHandoff(job, deps, attempt())).rejects.toBeInstanceOf(HandoffDeliveryRetry);
    expect(await deliveriesOf(t, first)).toMatchObject({
      hubspot: { state: 'pending', detail: HANDOFF_COPY.delivery.unavailable },
    });
    expect(await deliverHandoff(job, deps, attempt(true))).toBe('failed');
    expect(await deliveriesOf(t, first)).toMatchObject({
      hubspot: { state: 'failed', detail: HANDOFF_COPY.delivery.gaveUp },
    });

    const refused = `hubspot-${PORTAL}-802`;
    await guestMessage(t, refused);
    const second = await raise(t, refused, true);
    const forbidden = fakeHubspot(403);
    expect(
      await deliverHandoff(
        { ...job, handoffId: second },
        { clock, vault, hubspot: { fetch: forbidden.fetch } },
        attempt(),
      ),
    ).toBe('failed');
    const recorded = (await deliveriesOf(t, second)).hubspot;
    expect(recorded?.state).toBe('failed');
    expect(recorded?.detail).toContain('scope');
  });

  it('sends the guest line on web chat once per hand-off', async () => {
    const t = await setUp();
    const id = await raise(t, 'web-chat-1', false);
    expect(await deliveriesOf(t, id)).toMatchObject({ guest: { state: 'pending' } });
    const job = { orgId: t.orgId, workspaceId: t.workspaceId, handoffId: id, part: 'guest' };
    expect(await deliverHandoff(job, { clock, vault }, attempt())).toBe('sent');
    expect(await deliverHandoff(job, { clock, vault }, attempt())).toBe('skipped');
    const messages = await withTenant(t.tenant, (tx) =>
      tx
        .select({ body: conversationMessages.body, key: conversationMessages.idempotencyKey })
        .from(conversationMessages)
        .where(eq(conversationMessages.conversationId, 'web-chat-1')),
    );
    expect(messages).toEqual([{ body: HANDOFF_COPY.guestLine, key: `handoff:${id}` }]);
  });

  it('sends nothing that was still to be sent in a restored backup (ADR 0006)', async () => {
    const t = await setUp();
    const id = await raise(t, 'web-chat-restored', false);
    const target = { orgId: t.orgId, workspaceId: t.workspaceId } as never;
    expect(await skipPendingDeliveries(target, clock)).toBe(1);
    expect(await deliveriesOf(t, id)).toMatchObject({
      guest: { state: 'skipped', detail: HANDOFF_COPY.delivery.restored },
    });
    const job = { orgId: t.orgId, workspaceId: t.workspaceId, handoffId: id, part: 'guest' };
    expect(await deliverHandoff(job, { clock, vault }, attempt())).toBe('skipped');
    const messages = await withTenant(t.tenant, (tx) =>
      tx
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(eq(conversationMessages.conversationId, 'web-chat-restored')),
    );
    expect(messages).toEqual([]);
    expect(await skipPendingDeliveries(target, clock)).toBe(0);
  });

  it('drops a job whose hand-off is missing', async () => {
    const t = await setUp();
    expect(
      await deliverHandoff(
        { orgId: t.orgId, workspaceId: t.workspaceId, handoffId: newId('hof'), part: 'guest' },
        { clock, vault },
        attempt(),
      ),
    ).toBe('missing');
    expect(await deliverHandoff({ nope: true }, { clock, vault }, attempt())).toBe('missing');
  });
});
