// Inbound webhooks against the real migrations, roles, RLS, vault and gateway (T7.7, SPEC FR-113,
// SEC-03, SEC-08, SEC-10, D-06, D-40, D-165): create with the secret once, signed deliveries
// (signature, tolerance, replay of the same signed request, re-signed resends), the received
// counter, test delivery, rotate, disable, delete and the recent deliveries.

import { createHash, randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import type { CheckList, GatewayDeps } from '@weir/gateway';
import {
  Conflict,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
  WEBHOOK_COPY,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signWebhookBody } from '../channels/signature';
import { authenticateWebhookDelivery } from '../channels/webchat';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  receiveWebhookDelivery,
  rotateWebhookSecret,
  sendWebhookTest,
  setWebhookEnabled,
  webhookTestSample,
} from './webhooks';

const { events, ledgerEntries } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const clock = createFakeClock('2026-12-06T10:00:00.000Z');
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `webhooks${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const managerOf = (created: SignUpCreated, role = 'owner') => ({
  role,
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  } satisfies TenantCtx,
});

describe('inbound webhooks', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  let hookId: string;
  let slug: string;
  let secret: string;

  /** Signs `body` with `opts.secret` at `opts.at` and runs the api's path: verify, then receive. */
  const deliver = async (
    body: string,
    opts: { secret?: string; at?: Date; header?: string; deps?: Partial<GatewayDeps> } = {},
  ) => {
    const raw = new TextEncoder().encode(body);
    const now = clock.now();
    const at = opts.at ?? now;
    const auth = await authenticateWebhookDelivery({
      workspaceId: acme.workspaceId,
      slug,
      header:
        opts.header ?? signWebhookBody(opts.secret ?? secret, raw, Math.floor(at.getTime() / 1000)),
      rawBody: raw,
      now,
      vault,
    });
    if (auth.kind !== 'ok') return { auth };
    return {
      auth,
      delivery: await receiveWebhookDelivery(auth.webhook, raw, auth.signedAt, {
        ...opts.deps,
        clock,
      }),
    };
  };

  const hook = async () =>
    (await listWebhooks(managerOf(acme), acme.workspaceId)).find((row) => row.id === hookId);

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('createWebhook', () => {
    it('validates with the prototype copy and is for owners and admins only', async () => {
      await expect(
        createWebhook(
          managerOf(acme, 'builder'),
          acme.workspaceId,
          { name: 'PMS bookings', eventName: 'pms.booking.created' },
          { vault },
        ),
      ).rejects.toBeInstanceOf(Forbidden);
      const invalid = await createWebhook(
        managerOf(acme),
        acme.workspaceId,
        { name: 'x', eventName: 'nodots' },
        { vault },
      ).catch((error: unknown) => error);
      expect(invalid).toBeInstanceOf(ValidationFailed);
      expect((invalid as ValidationFailed).issues).toEqual([
        { path: 'name', message: WEBHOOK_COPY.nameRequired },
        { path: 'eventName', message: WEBHOOK_COPY.eventInvalid },
      ]);
    });

    it('seals the secret, returns it once, derives the slug and writes webhook.created', async () => {
      const created = await createWebhook(
        managerOf(acme),
        acme.workspaceId,
        { name: 'PMS bookings', eventName: 'pms.booking.created' },
        { vault },
      );
      hookId = created.webhook.id;
      slug = created.webhook.slug;
      secret = created.secret;
      expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
      expect(created.webhook).toMatchObject({
        name: 'PMS bookings',
        slug: 'pms-bookings',
        eventName: 'pms.booking.created',
        channel: null,
        status: 'active',
        receivedCount: 0,
        createdByName: 'Morgan West',
      });
      const again = await createWebhook(
        managerOf(acme),
        acme.workspaceId,
        { name: 'PMS  bookings!', eventName: 'pms.booking.updated' },
        { vault },
      );
      expect(again.webhook.slug).toBe('pms-bookings-2');
      const entries = await withTenant(managerOf(acme).tenant, (tx) =>
        tx
          .select({ summary: ledgerEntries.summary, payload: ledgerEntries.payload })
          .from(ledgerEntries)
          .where(eq(ledgerEntries.type, 'webhook.created')),
      );
      expect(entries[0]).toEqual({
        summary: 'PMS bookings webhook created',
        payload: { slug: 'pms-bookings', eventName: 'pms.booking.created', channel: null },
      });
      expect(JSON.stringify(entries)).not.toContain(secret);
      // Another tenant sees none of it.
      expect(await listWebhooks(managerOf(bravo), bravo.workspaceId)).toEqual([]);
      await expect(
        rotateWebhookSecret(managerOf(bravo), bravo.workspaceId, hookId, { vault }),
      ).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe('signed deliveries (FR-113)', () => {
    it('publishes the JSON body as the mapped event and counts it', async () => {
      const { auth, delivery } = await deliver('{"reservationId":"AA-1"}');
      expect(auth.kind).toBe('ok');
      expect(delivery?.kind).toBe('published');
      if (delivery?.kind !== 'published') return;
      expect(delivery.result.accepted).toBe(true);
      const [event] = await withTenant(managerOf(acme).tenant, (tx) =>
        tx
          .select()
          .from(events)
          .where(eq(events.id, delivery.result.event.id as never)),
      );
      expect(event).toMatchObject({
        name: 'pms.booking.created',
        data: { reservationId: 'AA-1' },
        source: { kind: 'webhook', id: hookId, label: 'PMS bookings' },
        test: false,
      });
      expect(await hook()).toMatchObject({ receivedCount: 1 });
    });

    it('refuses a wrong secret, a missing header and a timestamp outside five minutes', async () => {
      const body = '{"reservationId":"AA-2"}';
      expect((await deliver(body, { secret: 'whsec_wrong' })).auth).toMatchObject({
        kind: 'unauthorized',
        reason: 'mismatch',
      });
      expect((await deliver(body, { header: '' })).auth).toMatchObject({ reason: 'missing' });
      const late = new Date(clock.now().getTime() - 301_000);
      expect((await deliver(body, { at: late })).auth).toMatchObject({ reason: 'expired' });
      const early = new Date(clock.now().getTime() + 301_000);
      expect((await deliver(body, { at: early })).auth).toMatchObject({ reason: 'expired' });
      // Inside the tolerance on either side.
      const edge = new Date(clock.now().getTime() - 299_000);
      expect((await deliver('{"reservationId":"AA-3"}', { at: edge })).auth.kind).toBe('ok');
      expect(await hook()).toMatchObject({ receivedCount: 2 });
    });

    it('answers a replayed signed request with the first event and never publishes it twice', async () => {
      const at = new Date(clock.now().getTime() - 10_000);
      const header = signWebhookBody(
        secret,
        '{"reservationId":"AA-4"}',
        Math.floor(at.getTime() / 1000),
      );
      const first = await deliver('{"reservationId":"AA-4"}', { header });
      const replay = await deliver('{"reservationId":"AA-4"}', { header });
      expect(first.delivery?.kind).toBe('published');
      const firstId =
        first.delivery?.kind === 'published' ? first.delivery.result.event.id : undefined;
      expect(replay.delivery).toEqual({ kind: 'replayed', eventId: firstId });
      // A re-signed resend of the same body is the gateway's duplicate (D-06).
      const resent = await deliver('{"reservationId":"AA-4"}');
      expect(resent.delivery?.kind === 'published' && resent.delivery.result.duplicateOf).toBe(
        firstId,
      );
      const count = await withTenant(managerOf(acme).tenant, (tx) =>
        tx
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.name, 'pms.booking.created'), eq(events.status, 'accepted'))),
      );
      expect(count).toHaveLength(3);
      expect(await hook()).toMatchObject({ receivedCount: 3 });
    });

    it('refuses a body that is not a JSON object', async () => {
      await expect(deliver('[1,2]')).rejects.toBeInstanceOf(ValidationFailed);
    });
  });

  describe('test delivery (D-40)', () => {
    it('starts from the contract example or {}', async () => {
      expect(await webhookTestSample(managerOf(acme), acme.workspaceId, hookId)).toBe('{}');
    });

    it('signs and publishes a test event that is not counted', async () => {
      const before = (await hook())?.receivedCount;
      const result = await sendWebhookTest(
        managerOf(acme),
        acme.workspaceId,
        hookId,
        '{"reservationId":"AA-TEST"}',
        { vault, clock },
      );
      expect(result).toMatchObject({ accepted: true, duplicate: false, runCount: 0 });
      expect(result.checks.find((c) => c.k === 'Authentication')).toMatchObject({ ok: true });
      const [event] = await withTenant(managerOf(acme).tenant, (tx) =>
        tx
          .select({ test: events.test })
          .from(events)
          .where(eq(events.id, result.eventId as never)),
      );
      expect(event).toEqual({ test: true });
      expect((await hook())?.receivedCount).toBe(before);
      await expect(
        sendWebhookTest(managerOf(acme), acme.workspaceId, hookId, '[]', { vault, clock }),
      ).rejects.toBeInstanceOf(ValidationFailed);
    });

    it('lists recent deliveries newest first without bodies', async () => {
      const rows = await listWebhookDeliveries(managerOf(acme), acme.workspaceId, hookId);
      // AA-1, AA-3, AA-4, its re-signed resend and the test; the replay adds no row.
      expect(rows.length).toBe(5);
      expect(rows.filter((r) => r.test)).toHaveLength(1);
      expect(rows.map((r) => r.outcome).sort()).toEqual(
        ['accepted', 'accepted', 'accepted', 'accepted', 'duplicate'].sort(),
      );
      expect(JSON.stringify(rows)).not.toContain('AA-');
    });
  });

  describe('resending an unfinished delivery (D-169)', () => {
    const signedNow = (body: string) =>
      signWebhookBody(secret, body, Math.floor(clock.now().getTime() / 1000));

    it('publishes a resend of a rate-limited request again instead of answering a replay', async () => {
      const body = '{"reservationId":"AA-RL"}';
      const header = signedNow(body);
      const limited: CheckList = [
        ['Rate limit', () => ({ ok: false, d: '6 of 6', reason: 'Rate limit reached' })],
      ];
      const first = await deliver(body, { header, deps: { checks: limited } });
      expect(first.delivery?.kind === 'published' && first.delivery.result.accepted).toBe(false);
      // The sender obeys Retry-After and resends the identical signed bytes.
      const resent = await deliver(body, { header });
      expect(resent.delivery?.kind).toBe('published');
      if (resent.delivery?.kind !== 'published') return;
      expect(resent.delivery.result.accepted).toBe(true);
      const acceptedId = resent.delivery.result.event.id;
      // Now the guard answers a replay with the accepted event, and publishes nothing new.
      expect((await deliver(body, { header })).delivery).toEqual({
        kind: 'replayed',
        eventId: acceptedId,
      });
      const rows = await withTenant(managerOf(acme).tenant, (tx) =>
        tx
          .select({ outcome: schema.webhookDeliveries.outcome })
          .from(schema.webhookDeliveries)
          .where(eq(schema.webhookDeliveries.eventId, acceptedId as never)),
      );
      expect(rows).toEqual([{ outcome: 'accepted' }]);
    });

    it('takes over a claim left pending after a minute, but not a fresh one', async () => {
      const body = '{"reservationId":"AA-STALE"}';
      const t = Math.floor(clock.now().getTime() / 1000);
      const header = signWebhookBody(secret, body, t);
      const digest = createHash('sha256').update(`${t}.`).update(body).digest('hex');
      const claim = (ageMs: number) =>
        withTenant(managerOf(acme).tenant, (tx) =>
          tx.insert(schema.webhookDeliveries).values({
            id: newId('whd'),
            orgId: acme.orgId,
            workspaceId: acme.workspaceId,
            webhookId: hookId as never,
            receivedAt: new Date(clock.now().getTime() - ageMs).toISOString(),
            signedAt: new Date(t * 1000).toISOString(),
            digest,
            bodyBytes: body.length,
          }),
        );
      await claim(5_000);
      await expect(deliver(body, { header })).rejects.toBeInstanceOf(Conflict);
      await withTenant(managerOf(acme).tenant, (tx) =>
        tx.delete(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.digest, digest)),
      );
      await claim(61_000);
      const resent = await deliver(body, { header });
      expect(resent.delivery?.kind === 'published' && resent.delivery.result.accepted).toBe(true);
    });
  });

  describe('rotate, disable and delete', () => {
    it('rotates the secret: the old one fails at once, the new one works', async () => {
      const rotated = await rotateWebhookSecret(managerOf(acme), acme.workspaceId, hookId, {
        vault,
      });
      expect(rotated.secret).not.toBe(secret);
      const old = secret;
      secret = rotated.secret;
      expect((await deliver('{"n":1}', { secret: old })).auth).toMatchObject({
        reason: 'mismatch',
      });
      expect((await deliver('{"n":1}')).auth.kind).toBe('ok');
    });

    it('disables (404 to senders, no test), enables again and writes the ledger', async () => {
      const disabled = await setWebhookEnabled(managerOf(acme), acme.workspaceId, hookId, false);
      expect(disabled.status).toBe('disabled');
      expect((await deliver('{"n":2}')).auth).toEqual({ kind: 'not_found' });
      await expect(
        sendWebhookTest(managerOf(acme), acme.workspaceId, hookId, '{}', { vault, clock }),
      ).rejects.toBeInstanceOf(Conflict);
      await setWebhookEnabled(managerOf(acme), acme.workspaceId, hookId, true);
      expect((await deliver('{"n":2}')).auth.kind).toBe('ok');
      const types = await withTenant(managerOf(acme).tenant, (tx) =>
        tx
          .select({ type: ledgerEntries.type, summary: ledgerEntries.summary })
          .from(ledgerEntries)
          .where(sql`${ledgerEntries.subject}->>'id' = ${hookId}`)
          .orderBy(ledgerEntries.seq),
      );
      expect(types.map((t) => t.type)).toEqual([
        'webhook.created',
        'webhook.rotated',
        'webhook.disabled',
        'webhook.enabled',
      ]);
    });

    it('deletes: senders get 404, the row leaves the list and the address is free again', async () => {
      await deleteWebhook(managerOf(acme), acme.workspaceId, hookId);
      expect((await deliver('{"n":3}')).auth).toEqual({ kind: 'not_found' });
      expect(await hook()).toBeUndefined();
      const reused = await createWebhook(
        managerOf(acme),
        acme.workspaceId,
        { name: 'PMS bookings', eventName: 'pms.booking.created' },
        { vault },
      );
      expect(reused.webhook.slug).toBe('pms-bookings');
    });
  });
});
