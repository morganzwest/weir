// Aircall (D-351) against the real migrations and roles: connecting (credentials checked, Weir's
// webhook created, secrets sealed), webhook calls (token checked in constant time, events
// published through the gateway once, redeliveries, paused and turned-off events, forged tokens,
// unknown connections), actions as connector contracts, and disconnecting. Aircall is a fake
// fetch: no call leaves the machine.

import { randomBytes } from 'node:crypto';
import {
  type AircallConnectionId,
  aircallConnections,
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter } from '@weir/gateway';
import type { FetchLike } from '@weir/integrations';
import { signUpSchema, ValidationFailed } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listConnectorTools } from '../connectors/query';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  aircallHookUrl,
  createAircallConnection,
  deleteAircallConnection,
  listAircallConnections,
  receiveAircallWebhook,
  updateAircallAction,
  updateAircallConnection,
} from './aircall';

const { events, contracts, policies } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const NOW = new Date('2026-12-13T10:00:00.000Z');
const HOOKS = 'https://hooks.weir.example';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `aircall${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `Aircall ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const tenantOf = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [created.workspaceId],
  userId: created.userId,
  actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
});
const actorOf = (created: SignUpCreated) => ({ tenant: tenantOf(created), role: 'owner' as const });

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

/** A fake Aircall: each created webhook gets its own token; records webhook URLs and deletes. */
function fakeAircall(options: { refuse?: boolean; webhookFails?: boolean } = {}) {
  const webhooks = new Map<string, { url: string; token: string }>();
  const deleted: string[] = [];
  let seq = 0;
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const json = (status: number, body: unknown) =>
      new Response(body === null ? null : JSON.stringify(body), { status });
    if (options.refuse) return json(403, { error: 'Forbidden' });
    if (init.method === 'GET' && u.pathname === '/v1/ping') return json(200, { ping: 'pong' });
    if (init.method === 'GET' && u.pathname === '/v1/company') {
      return json(200, { company: { name: 'Acme Apartments' } });
    }
    if (init.method === 'POST' && u.pathname === '/v1/webhooks') {
      if (options.webhookFails) return json(400, { error: 'max webhooks' });
      seq += 1;
      const id = `c2501111-8a69-4342-bb34-${String(seq).padStart(12, '0')}`;
      const body = JSON.parse(String(init.body)) as { url: string };
      const token = `token-${seq}-${randomBytes(4).toString('hex')}`;
      webhooks.set(id, { url: body.url, token });
      return json(201, { webhook: { webhook_id: id, url: body.url, token, active: true } });
    }
    if (init.method === 'DELETE' && u.pathname.startsWith('/v1/webhooks/')) {
      const id = decodeURIComponent(u.pathname.slice('/v1/webhooks/'.length));
      deleted.push(id);
      webhooks.delete(id);
      return json(204, null);
    }
    return json(404, { error: 'not found' });
  };
  return { fetch, webhooks, deleted };
}

const deps = (fetch: FetchLike, hooksBaseUrl: string | null = HOOKS) => ({
  vault,
  hooksBaseUrl,
  fetch,
});

const callEnded = (token: string, data: Record<string, unknown> = {}) =>
  new TextEncoder().encode(
    JSON.stringify({
      resource: 'call',
      event: 'call.ended',
      timestamp: 1765620130,
      token,
      data: {
        id: 812,
        direction: 'inbound',
        status: 'done',
        missed_call_reason: 'no_available_agent',
        started_at: 1765620000,
        answered_at: null,
        ended_at: 1765620030,
        duration: 30,
        raw_digits: '+44 20 7946 0000',
        number: { id: 33, name: 'Reservations', digits: '+44 20 7946 0999' },
        tags: [],
        ...data,
      },
    }),
  );

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('aircallHookUrl', () => {
  it('gives a public https address only', () => {
    expect(aircallHookUrl('https://hooks.weir.example', 'acn_x')).toBe(
      'https://hooks.weir.example/v1/hooks/aircall/acn_x',
    );
    expect(aircallHookUrl('http://hooks.weir.example', 'acn_x')).toBeNull();
    expect(aircallHookUrl('https://localhost:4000', 'acn_x')).toBeNull();
    expect(aircallHookUrl('https://127.0.0.1', 'acn_x')).toBeNull();
    expect(aircallHookUrl(null, 'acn_x')).toBeNull();
  });
});

describe('connecting', () => {
  it('checks the credentials, creates Weir’s webhook and never returns a secret', async () => {
    const acme = await signUp();
    const aircall = fakeAircall();
    const view = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'api-id-1', apiToken: 'api-token-secret' },
      deps(aircall.fetch),
    );
    expect(view).toMatchObject({
      name: 'Reservations',
      companyName: 'Acme Apartments',
      status: 'active',
      webhook: true,
      lastError: null,
      actionPrefix: null,
    });
    expect(view.triggers).toHaveLength(5);
    expect(view.actions.map((a) => a.enabled)).toEqual([false, false, false, false]);
    expect(JSON.stringify(view)).not.toMatch(/api-token-secret|token-1/);
    const [hook] = [...aircall.webhooks.values()];
    expect(hook?.url).toBe(`${HOOKS}/v1/hooks/aircall/${view.id}`);
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(aircallConnections)
        .where(eq(aircallConnections.id, view.id as AircallConnectionId)),
    );
    expect(row?.credentialsEnc).not.toContain('api-token-secret');
    expect(row?.webhookTokenEnc).toMatch(/^cv\d+\./);
  });

  it('refuses credentials Aircall refuses, with a field message', async () => {
    const acme = await signUp();
    const error = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'id', apiToken: 'wrong' },
      deps(fakeAircall({ refuse: true }).fetch),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationFailed);
    expect((error as ValidationFailed).issues[0]?.path).toBe('apiToken');
  });

  it('connects without a webhook on a Weir without a public address and says why', async () => {
    const acme = await signUp();
    const aircall = fakeAircall();
    const view = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Local', apiId: 'id', apiToken: 'token' },
      deps(aircall.fetch, 'http://localhost:4000'),
    );
    expect(view.webhook).toBe(false);
    expect(view.lastError).toContain('public https address');
    expect(aircall.webhooks.size).toBe(0);
  });

  it('lets only owners and admins manage connections', async () => {
    const acme = await signUp();
    await expect(
      listAircallConnections({ tenant: tenantOf(acme), role: 'member' as never }, acme.workspaceId),
    ).rejects.toThrow();
  });
});

describe('webhook calls', () => {
  async function connected() {
    const acme = await signUp();
    const aircall = fakeAircall();
    const view = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'api-id', apiToken: 'api-token' },
      deps(aircall.fetch),
    );
    const token = [...aircall.webhooks.values()][0]?.token ?? '';
    const router = createFlowRouter({ queue: recordingQueue() });
    const hookDeps = { clock: { now: () => NOW }, gateway: { router } };
    return { acme, aircall, view, token, hookDeps };
  }

  it('publishes a missed call once, with the connection as the verified principal', async () => {
    const { acme, view, token, hookDeps } = await connected();
    const first = await receiveAircallWebhook(
      { connectionId: view.id, rawBody: callEnded(token), now: NOW, vault },
      hookDeps,
    );
    expect(first).toMatchObject({ kind: 'ok', event: 'aircall.call.missed', duplicate: false });
    const again = await receiveAircallWebhook(
      { connectionId: view.id, rawBody: callEnded(token), now: NOW, vault },
      hookDeps,
    );
    expect(again).toMatchObject({ kind: 'ok', event: 'aircall.call.missed', duplicate: true });
    const rows = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ name: events.name, status: events.status, data: events.data })
        .from(events)
        .where(
          and(eq(events.workspaceId, acme.workspaceId), eq(events.name, 'aircall.call.missed')),
        ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('accepted');
    expect(rows[0]?.data).toMatchObject({
      call: { callId: '812', missedReason: 'no_available_agent', direction: 'inbound' },
    });
    const [listed] = await listAircallConnections(actorOf(acme), acme.workspaceId);
    expect(listed?.lastWebhookAt).toBe(NOW.toISOString());
  });

  it('publishes a rate-limited call once when Aircall sends it again', async () => {
    const { acme, view, token, hookDeps } = await connected();
    await withTenant(tenantOf(acme), (tx) =>
      tx
        .update(policies)
        .set({ sourceRateLimit: 1 })
        .where(eq(policies.workspaceId, acme.workspaceId)),
    );
    const receive = (id: number, afterSeconds: number) => {
      const now = new Date(NOW.getTime() + afterSeconds * 1000);
      return receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded(token, { id }), now, vault },
        { ...hookDeps, clock: { now: () => now } },
      );
    };
    expect(await receive(812, 0)).toMatchObject({ kind: 'ok', duplicate: false });
    expect(await receive(813, 1)).toEqual({ kind: 'rate_limited' });
    expect(await receive(813, 65)).toMatchObject({
      kind: 'ok',
      event: 'aircall.call.missed',
      duplicate: false,
    });
    expect(await receive(813, 130)).toMatchObject({ kind: 'ok', duplicate: true });
  });

  it('refuses a forged or missing token and unknown connections, storing nothing', async () => {
    const { acme, view, hookDeps } = await connected();
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded('forged'), now: NOW, vault },
        hookDeps,
      ),
    ).toEqual({ kind: 'unauthorized', reason: 'mismatch' });
    expect(
      await receiveAircallWebhook(
        {
          connectionId: view.id,
          rawBody: new TextEncoder().encode('{"event":"call.ended"}'),
          now: NOW,
          vault,
        },
        hookDeps,
      ),
    ).toEqual({ kind: 'unauthorized', reason: 'missing' });
    expect(
      await receiveAircallWebhook(
        {
          connectionId: 'acn_01h455vb4pex5vsknk084sn02q',
          rawBody: callEnded('x'),
          now: NOW,
          vault,
        },
        hookDeps,
      ),
    ).toEqual({ kind: 'not_found' });
    const rows = await withTenant(tenantOf(acme), (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.workspaceId, acme.workspaceId)),
    );
    expect(rows).toHaveLength(0);
  });

  it('publishes nothing while paused or for an event the connection turned off', async () => {
    const { acme, aircall, view, token, hookDeps } = await connected();
    await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { triggers: ['aircall.call.ended'] },
      deps(aircall.fetch),
    );
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded(token), now: NOW, vault },
        hookDeps,
      ),
    ).toEqual({ kind: 'ok', event: null, eventId: null, duplicate: false });
    await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { status: 'paused', triggers: ['aircall.call.missed'] },
      deps(aircall.fetch),
    );
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded(token), now: NOW, vault },
        hookDeps,
      ),
    ).toEqual({ kind: 'ok', event: null, eventId: null, duplicate: false });
  });

  it('replacing the credentials makes a new webhook and retires the old token', async () => {
    const { acme, aircall, view, token, hookDeps } = await connected();
    await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { apiId: 'new-id', apiToken: 'new-token' },
      deps(aircall.fetch),
    );
    expect(aircall.deleted).toHaveLength(1);
    expect(aircall.webhooks.size).toBe(1);
    const fresh = [...aircall.webhooks.values()][0]?.token ?? '';
    expect(fresh).not.toBe(token);
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded(token), now: NOW, vault },
        hookDeps,
      ),
    ).toEqual({ kind: 'unauthorized', reason: 'mismatch' });
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded(fresh), now: NOW, vault },
        hookDeps,
      ),
    ).toMatchObject({ kind: 'ok', event: 'aircall.call.missed' });
  });
});

describe('a webhook the admin adds in Aircall (D-353)', () => {
  it('connects without one, takes the pasted token, keeps it when the key changes, and hands back', async () => {
    const acme = await signUp();
    const aircall = fakeAircall();
    const router = createFlowRouter({ queue: recordingQueue() });
    const hookDeps = { clock: { now: () => NOW }, gateway: { router } };
    const view = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'api-id', apiToken: 'api-token', webhook: 'manual' },
      deps(aircall.fetch),
    );
    expect(aircall.webhooks.size).toBe(0);
    expect(view).toMatchObject({ webhook: false, webhookSetup: 'none', lastError: null });
    // No token yet: the same answer as an unknown connection.
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded('anything'), now: NOW, vault },
        hookDeps,
      ),
    ).toEqual({ kind: 'not_found' });

    const manual = await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { webhookToken: 'pasted-token-123' },
      deps(aircall.fetch),
    );
    expect(manual).toMatchObject({ webhook: true, webhookSetup: 'manual' });
    expect(JSON.stringify(manual)).not.toContain('pasted-token-123');
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded('pasted-token-123'), now: NOW, vault },
        hookDeps,
      ),
    ).toMatchObject({ kind: 'ok', event: 'aircall.call.missed' });

    // New credentials do not touch a webhook the admin added.
    const rotated = await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { apiId: 'new-id', apiToken: 'new-token' },
      deps(aircall.fetch),
    );
    expect(rotated.webhookSetup).toBe('manual');
    expect(aircall.webhooks.size).toBe(0);

    // Weir creates its own; the pasted token stops working.
    const weir = await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { resetWebhook: true },
      deps(aircall.fetch),
    );
    expect(weir.webhookSetup).toBe('weir');
    expect(
      await receiveAircallWebhook(
        { connectionId: view.id, rawBody: callEnded('pasted-token-123'), now: NOW, vault },
        hookDeps,
      ),
    ).toEqual({ kind: 'unauthorized', reason: 'mismatch' });

    // Back to one the admin added: Weir deletes its own in Aircall first.
    const back = await updateAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      view.id,
      { webhookToken: 'second-token' },
      deps(aircall.fetch),
    );
    expect(back.webhookSetup).toBe('manual');
    expect(aircall.webhooks.size).toBe(0);
    expect(aircall.deleted).toHaveLength(1);

    const removed = await deleteAircallConnection(actorOf(acme), acme.workspaceId, view.id, {
      vault,
      fetch: aircall.fetch,
    });
    expect(removed).toEqual({ webhookDeleted: false, manualWebhook: true });
  });

  it('refuses a token and Let Weir create it in one change', async () => {
    const acme = await signUp();
    const aircall = fakeAircall();
    const view = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'api-id', apiToken: 'api-token', webhook: 'manual' },
      deps(aircall.fetch),
    );
    await expect(
      updateAircallConnection(
        actorOf(acme),
        acme.workspaceId,
        view.id,
        { webhookToken: 'x', resetWebhook: true },
        deps(aircall.fetch),
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });
});

describe('actions and disconnecting', () => {
  it('turns an action into a connector contract, and disconnecting deprecates it', async () => {
    const acme = await signUp();
    const aircall = fakeAircall();
    const view = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'api-id', apiToken: 'api-token' },
      deps(aircall.fetch),
    );
    const on = await updateAircallAction(actorOf(acme), acme.workspaceId, view.id, 'tag_call', {
      enabled: true,
    });
    expect(on.actionPrefix).toBe('aircall');
    expect(on.actions.find((a) => a.action === 'tag_call')).toMatchObject({
      enabled: true,
      contractName: 'aircall.tag_call',
      risk: 'low',
    });
    const tools = await listConnectorTools(tenantOf(acme), acme.workspaceId);
    expect(tools.map((t) => t.contractName)).toContain('aircall.tag_call');

    const result = await deleteAircallConnection(actorOf(acme), acme.workspaceId, view.id, {
      vault,
      fetch: aircall.fetch,
    });
    expect(result).toEqual({ webhookDeleted: true, manualWebhook: false });
    expect(aircall.webhooks.size).toBe(0);
    const [contract] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ status: contracts.status })
        .from(contracts)
        .where(eq(contracts.name, 'aircall.tag_call')),
    );
    expect(contract?.status).toBe('deprecated');

    // Connecting again and turning the action on takes the orphaned contract back (D-171).
    const again = await createAircallConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Reservations', apiId: 'api-id', apiToken: 'api-token' },
      deps(aircall.fetch),
    );
    const back = await updateAircallAction(actorOf(acme), acme.workspaceId, again.id, 'tag_call', {
      enabled: true,
    });
    expect(back.actions.find((a) => a.action === 'tag_call')?.contractName).toBe(
      'aircall.tag_call',
    );
  });
});
