// Stripe connections, webhooks and actions against the real migrations and roles (D-350, SEC-01,
// SEC-03). Stripe is a fake behind an injected fetch; nothing leaves the machine.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  type StripeConnectionId,
  schema,
  stripeConnections,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter } from '@weir/gateway';
import { type FetchLike, stripeSignatureHeader } from '@weir/integrations';
import { Conflict, signUpSchema, stripeKeyPurpose, ValidationFailed } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { IntegrationActor } from './actor';
import {
  createStripeConnection,
  deleteStripeConnection,
  listStripeConnections,
  receiveStripeWebhook,
  updateStripeConnection,
} from './stripe';
import { updateStripeAction } from './stripe-actions';

const { contracts, events, ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const KEY = 'rk_test_51Weir0000000000000000000000000abcd';
const SECRET = 'whsec_test_secret_0001';
const NOW = new Date('2026-12-13T10:00:00.000Z');
const HOOKS = 'https://hooks.weir.example';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `stripe${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `Stripe ${counter}`,
      terms: true,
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

/** A Stripe account in memory: its webhook endpoints, and every call Weir made. */
function fakeStripe(account = 'acct_1Weir') {
  const state = {
    endpoints: new Map<string, { url: string; events: string[]; disabled: boolean }>(),
    calls: [] as { method: string; path: string; body: string; idempotencyKey: string | null }[],
    keyStatus: 200,
    deleteStatus: 200,
  };
  let next = 0;
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? init.body : '';
    state.calls.push({
      method,
      path: url.pathname,
      body,
      idempotencyKey: headers.get('idempotency-key'),
    });
    if (headers.get('authorization') !== `Bearer ${KEY}`) {
      return json(401, { error: { type: 'invalid_request_error' } });
    }
    if (state.keyStatus !== 200) return json(state.keyStatus, { error: { type: 'api_error' } });
    const form = new URLSearchParams(body);
    const formEvents = [...form.entries()]
      .filter(([k]) => k.startsWith('enabled_events['))
      .map(([, v]) => v);
    if (url.pathname === '/v1/account') return json(200, { id: account, object: 'account' });
    if (url.pathname === '/v1/webhook_endpoints' && method === 'GET') {
      return json(200, { object: 'list', data: [], has_more: false });
    }
    if (url.pathname === '/v1/webhook_endpoints' && method === 'POST') {
      next += 1;
      const id = `we_${next}`;
      state.endpoints.set(id, { url: form.get('url') ?? '', events: formEvents, disabled: false });
      return json(200, { id, object: 'webhook_endpoint', secret: SECRET });
    }
    const match = /^\/v1\/webhook_endpoints\/(we_\w+)$/.exec(url.pathname);
    if (match?.[1]) {
      const endpoint = state.endpoints.get(match[1]);
      if (method === 'DELETE') {
        if (state.deleteStatus !== 200) return json(state.deleteStatus, { error: {} });
        state.endpoints.delete(match[1]);
        return json(200, { id: match[1], deleted: true });
      }
      if (!endpoint) return json(404, { error: { type: 'invalid_request_error' } });
      if (formEvents.length > 0) endpoint.events = formEvents;
      if (form.has('disabled')) endpoint.disabled = form.get('disabled') === 'true';
      return json(200, { id: match[1], object: 'webhook_endpoint' });
    }
    return json(404, { error: { type: 'invalid_request_error' } });
  };
  return { state, fetch };
}

function recordingQueue(): JobQueue {
  return {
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

async function connected() {
  const acme = await signUp();
  const stripe = fakeStripe();
  const deps = { vault, hooksBaseUrl: HOOKS, fetch: stripe.fetch };
  const connection = await createStripeConnection(
    actorOf(acme),
    acme.workspaceId,
    { name: 'Stripe UK', key: KEY },
    deps,
  );
  const deliver = (body: unknown, over: { secret?: string; at?: Date } = {}) => {
    const raw = JSON.stringify(body);
    const at = over.at ?? NOW;
    return receiveStripeWebhook({
      connectionId: connection.id,
      rawBody: new TextEncoder().encode(raw),
      signature: stripeSignatureHeader(over.secret ?? SECRET, raw, Math.floor(at.getTime() / 1000)),
      now: NOW,
      vault,
      gateway: { router: createFlowRouter({ queue: recordingQueue() }) },
    });
  };
  const eventsOf = () =>
    withTenant(tenantOf(acme), (tx) =>
      tx.select().from(events).where(eq(events.workspaceId, acme.workspaceId)),
    );
  return { acme, stripe, deps, connection, deliver, eventsOf };
}

const paymentFailed = (id = 'evt_1') => ({
  id,
  object: 'event',
  type: 'payment_intent.payment_failed',
  created: Math.floor(NOW.getTime() / 1000),
  livemode: false,
  data: {
    object: {
      id: 'pi_1',
      object: 'payment_intent',
      amount: 12500,
      currency: 'gbp',
      customer: 'cus_1',
      description: 'Deposit',
      metadata: { booking_reference: 'HH-24811' },
      last_payment_error: {
        code: 'card_declined',
        decline_code: 'insufficient_funds',
        message: 'Your card has insufficient funds.',
        payment_method: { card: { last4: '4242' } },
      },
    },
  },
});

describe('Stripe connections (D-350)', () => {
  it('creates the endpoint, seals the key and secret, and keeps both out of the view and ledger', async () => {
    const { acme, stripe, connection } = await connected();
    expect(connection).toMatchObject({
      name: 'Stripe UK',
      mode: 'test',
      accountId: 'acct_1Weir',
      keyHint: 'abcd',
      status: 'active',
      endpointId: 'we_1',
      actionPrefix: null,
    });
    expect(connection.actions.every((a) => !a.enabled)).toBe(true);
    const endpoint = stripe.state.endpoints.get('we_1');
    expect(endpoint?.url).toBe(`${HOOKS}/v1/hooks/stripe/${connection.id}`);
    expect(endpoint?.events).toHaveLength(7);
    const create = stripe.state.calls.find((c) => c.method === 'POST');
    expect(create?.idempotencyKey).toBe(`weir-endpoint-${connection.id}`);

    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(stripeConnections)
        .where(eq(stripeConnections.id, connection.id as StripeConnectionId)),
    );
    expect(row?.keyEnc).not.toContain(KEY);
    expect(row?.webhookSecretEnc).not.toContain(SECRET);
    await expect(
      vault.decrypt(
        { orgId: acme.orgId, purpose: stripeKeyPurpose(connection.id) },
        row?.keyEnc ?? '',
      ),
    ).resolves.toBe(KEY);
    const all = JSON.stringify(await listStripeConnections(actorOf(acme), acme.workspaceId));
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(SECRET);
    const ledger = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.workspaceId, acme.workspaceId)),
    );
    const connectedEntry = ledger.find((e) => e.type === 'integration.connected');
    expect(connectedEntry).toBeDefined();
    expect(JSON.stringify(ledger)).not.toContain(KEY);
    expect(JSON.stringify(ledger)).not.toContain(SECRET);
  });

  it('refuses builders, secret keys and a second copy of the same account', async () => {
    const { acme, deps } = await connected();
    await expect(
      createStripeConnection(
        actorOf(acme, 'builder'),
        acme.workspaceId,
        { name: 'Stripe', key: KEY },
        deps,
      ),
    ).rejects.toThrow();
    await expect(
      createStripeConnection(
        actorOf(acme),
        acme.workspaceId,
        { name: 'Stripe', key: 'sk_test_123' },
        deps,
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      createStripeConnection(actorOf(acme), acme.workspaceId, { name: 'Again', key: KEY }, deps),
    ).rejects.toBeInstanceOf(Conflict);
  });

  it('pauses by turning the endpoint off in Stripe and changes its events', async () => {
    const { acme, stripe, deps, connection } = await connected();
    const paused = await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { status: 'paused' },
      deps,
    );
    expect(paused.status).toBe('paused');
    expect(stripe.state.endpoints.get('we_1')?.disabled).toBe(true);
    const changed = await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { status: 'active', events: ['stripe.payment.failed'] },
      deps,
    );
    expect(changed.events).toEqual(['stripe.payment.failed']);
    expect(stripe.state.endpoints.get('we_1')).toMatchObject({
      disabled: false,
      events: ['payment_intent.payment_failed'],
    });
  });
});

describe('Stripe webhooks (D-350)', () => {
  it('publishes one minimal event per Stripe event, as the connection', async () => {
    const { connection, deliver, eventsOf } = await connected();
    const first = await deliver(paymentFailed());
    expect(first).toMatchObject({ kind: 'accepted', duplicate: false });
    const again = await deliver(paymentFailed());
    expect(again).toMatchObject({ kind: 'accepted', duplicate: true });
    if (first.kind === 'accepted' && again.kind === 'accepted') {
      expect(again.eventId).toBe(first.eventId);
    }
    const published = await eventsOf();
    expect(published).toHaveLength(1);
    const [event] = published;
    expect(event?.name).toBe('stripe.payment.failed');
    expect(event?.source).toMatchObject({ kind: 'channel', id: connection.id });
    expect(event?.data).toMatchObject({
      paymentIntentId: 'pi_1',
      amount: 12500,
      currency: 'gbp',
      failureCode: 'card_declined',
      declineCode: 'insufficient_funds',
      metadata: { booking_reference: 'HH-24811' },
      stripe: { eventId: 'evt_1', type: 'payment_intent.payment_failed', livemode: false },
    });
    const stored = JSON.stringify(event?.data);
    expect(stored).not.toContain('4242');
    expect(stored).not.toContain('insufficient funds.');
  });

  it('refuses wrong and stale signatures, and ignores paused connections and other types', async () => {
    const { acme, deps, connection, deliver, eventsOf } = await connected();
    expect(await deliver(paymentFailed(), { secret: 'whsec_wrong' })).toEqual({
      kind: 'unauthorized',
      reason: 'mismatch',
    });
    expect(await deliver(paymentFailed(), { at: new Date(NOW.getTime() - 10 * 60_000) })).toEqual({
      kind: 'unauthorized',
      reason: 'expired',
    });
    expect(await deliver({ ...paymentFailed('evt_2'), type: 'customer.created' })).toEqual({
      kind: 'ignored',
      reason: 'not_subscribed',
    });
    await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { status: 'paused' },
      deps,
    );
    expect(await deliver(paymentFailed('evt_3'))).toEqual({ kind: 'ignored', reason: 'paused' });
    expect(await eventsOf()).toHaveLength(0);
  });

  it('answers not found for unknown connections and other prefixes', async () => {
    const result = await receiveStripeWebhook({
      connectionId: 'stc_01kbqz3t5ee8j9w0r5w1y2z3a4',
      rawBody: new Uint8Array(),
      signature: undefined,
      now: NOW,
      vault,
    });
    expect(result).toEqual({ kind: 'not_found' });
    expect(
      await receiveStripeWebhook({
        connectionId: 'hsc_01kbqz3t5ee8j9w0r5w1y2z3a4',
        rawBody: new Uint8Array(),
        signature: undefined,
        now: NOW,
        vault,
      }),
    ).toEqual({ kind: 'not_found' });
  });
});

describe('an endpoint the admin adds in Stripe (D-353)', () => {
  const MINE = 'whsec_added_by_hand_0123456789';

  it('connects without an endpoint, takes the pasted secret, and switches to Weir’s and back', async () => {
    const acme = await signUp();
    const stripe = fakeStripe();
    const deps = { vault, hooksBaseUrl: HOOKS, fetch: stripe.fetch };
    const connection = await createStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Stripe UK', key: KEY, webhook: 'manual' },
      deps,
    );
    expect(stripe.state.endpoints.size).toBe(0);
    expect(connection).toMatchObject({ endpointId: null, webhookSetup: 'none' });
    let delivery = 0;
    const deliver = (secret: string) => {
      delivery += 1;
      const raw = JSON.stringify(paymentFailed(`evt_manual_${delivery}`));
      return receiveStripeWebhook({
        connectionId: connection.id,
        rawBody: new TextEncoder().encode(raw),
        signature: stripeSignatureHeader(secret, raw, Math.floor(NOW.getTime() / 1000)),
        now: NOW,
        vault,
        gateway: { router: createFlowRouter({ queue: recordingQueue() }) },
      });
    };
    // No secret yet: the same answer as an unknown connection.
    expect(await deliver(MINE)).toEqual({ kind: 'not_found' });

    // Events and pausing change nothing in Stripe while there is no endpoint of Weir's.
    const before = stripe.state.calls.length;
    await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { events: ['stripe.payment.failed'] },
      deps,
    );
    expect(
      stripe.state.calls.slice(before).filter((c) => c.path.startsWith('/v1/webhook_endpoints')),
    ).toEqual([]);

    const manual = await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { webhookSecret: MINE },
      deps,
    );
    expect(manual).toMatchObject({ endpointId: null, webhookSetup: 'manual' });
    expect(JSON.stringify(manual)).not.toContain(MINE);
    expect(await deliver(MINE)).toMatchObject({ kind: 'accepted' });

    const weir = await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { createEndpoint: true },
      deps,
    );
    expect(weir.webhookSetup).toBe('weir');
    expect(stripe.state.endpoints.size).toBe(1);
    expect([...stripe.state.endpoints.values()][0]?.events).toEqual([
      'payment_intent.payment_failed',
    ]);
    expect(await deliver(MINE)).toMatchObject({ kind: 'unauthorized' });
    expect(await deliver(SECRET)).toMatchObject({ kind: 'accepted' });

    // Back to one the admin added: Weir deletes its own endpoint first.
    const back = await updateStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      { webhookSecret: MINE },
      deps,
    );
    expect(back).toMatchObject({ endpointId: null, webhookSetup: 'manual' });
    expect(stripe.state.endpoints.size).toBe(0);

    const removed = await deleteStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      deps,
    );
    expect(removed).toEqual({ endpointRemoved: false, manualEndpoint: true });
  });

  it('refuses a secret that is not a Stripe signing secret', async () => {
    const { acme, deps, connection } = await connected();
    await expect(
      updateStripeConnection(
        actorOf(acme),
        acme.workspaceId,
        connection.id,
        { webhookSecret: 'sk_test_nope' },
        deps,
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });
});

describe('Stripe actions and disconnecting (D-350)', () => {
  it('turns an action into a contract, and deprecates it when the connection goes', async () => {
    const { acme, stripe, deps, connection } = await connected();
    const view = await updateStripeAction(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      'refund_payment',
      { enabled: true },
    );
    expect(view.actionPrefix).toBe('stripe');
    const refund = view.actions.find((a) => a.name === 'refund_payment');
    expect(refund).toMatchObject({
      enabled: true,
      contractName: 'stripe.refund_payment',
      risk: 'high',
    });
    const contractOf = () =>
      withTenant(tenantOf(acme), (tx) =>
        tx
          .select({ status: contracts.status, risk: contracts.risk })
          .from(contracts)
          .where(
            and(
              eq(contracts.workspaceId, acme.workspaceId),
              eq(contracts.name, 'stripe.refund_payment'),
            ),
          )
          .then((rows) => rows[0]),
      );
    expect(await contractOf()).toEqual({ status: 'active', risk: 'high' });

    const removed = await deleteStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      deps,
    );
    expect(removed).toEqual({ endpointRemoved: true, manualEndpoint: false });
    expect(stripe.state.endpoints.size).toBe(0);
    expect(await contractOf()).toEqual({ status: 'deprecated', risk: 'high' });
    expect(await listStripeConnections(actorOf(acme), acme.workspaceId)).toEqual([]);

    // Connected again, the action takes back its deprecated contract (D-171).
    const again = await createStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Stripe UK', key: KEY },
      deps,
    );
    await updateStripeAction(actorOf(acme), acme.workspaceId, again.id, 'refund_payment', {
      enabled: true,
    });
    expect(await contractOf()).toEqual({ status: 'active', risk: 'high' });
  });

  it('removes the connection and says so when Stripe would not delete the endpoint', async () => {
    const { acme, stripe, deps, connection } = await connected();
    stripe.state.deleteStatus = 500;
    const removed = await deleteStripeConnection(
      actorOf(acme),
      acme.workspaceId,
      connection.id,
      deps,
    );
    expect(removed).toEqual({ endpointRemoved: false, manualEndpoint: false });
    expect(await listStripeConnections(actorOf(acme), acme.workspaceId)).toEqual([]);
  });
});
