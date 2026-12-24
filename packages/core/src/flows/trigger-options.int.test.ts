// New flow dialog trigger options against the real migrations and RLS (T5.5, FR-60, SEC-01,
// D-154): recent event names with counts, active plain webhooks, permissions, tenant isolation.

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { publish } from '@weir/gateway';
import { Forbidden, NotFound, signUpSchema } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type EventSender, sendConsoleEvent } from '../events/send';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { newFlowTriggerOptions } from './trigger-options';

const hashPassword = async (password: string) => `test-hash:${password.length}`;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `trigger-options${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function senderOf(created: SignUpCreated, role = 'owner'): EventSender {
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  return {
    tenant,
    workspace: { id: created.workspaceId },
    role,
    user: { id: created.userId, name: 'Morgan West' },
  };
}

async function send(sender: EventSender, name: string) {
  clock.advance(1_000);
  const sent = await sendConsoleEvent(
    sender,
    { name, payload: '{}', idempotencyKey: '' },
    { clock },
  );
  expect(sent.accepted).toBe(true);
}

describe('newFlowTriggerOptions', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
    const owner = senderOf(acme);
    await send(owner, 'guest.checkin.early_request');
    await send(owner, 'guest.checkin.early_request');
    await send(owner, 'guest.message.received');
    await send(senderOf(bravo), 'bravo.secret.thing');
    const hookId = newId('whk');
    await withTenant(owner.tenant, (tx) =>
      tx.insert(schema.webhooks).values({
        id: hookId,
        orgId: acme.orgId,
        workspaceId: acme.workspaceId,
        name: 'Booking engine',
        slug: 'booking-engine',
        eventName: 'guest.checkin.early_request',
        secretEnc: 'cv1.c2VhbGVk',
      }),
    );
    // Deliveries: one from this webhook counts; a test one and another webhook's do not.
    const deliver = async (id: string, key: string, test: boolean) => {
      clock.advance(1_000);
      const result = await publish(
        owner.tenant,
        {
          workspaceId: acme.workspaceId,
          name: 'guest.checkin.early_request',
          data: {},
          source: { kind: 'webhook', id, label: 'Booking engine' },
          principal: {
            kind: 'webhook',
            webhookId: id as never,
            workspaceId: acme.workspaceId,
            signatureVerified: true,
          },
          idempotencyKey: key,
          test,
        },
        { clock },
      );
      expect(result.event).toMatchObject({ status: 'accepted' });
    };
    await deliver(hookId, 'd1', false);
    await deliver(hookId, 'd2', true);
    await deliver(newId('whk'), 'd3', false);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const input = { timeZone: 'Europe/London', now: new Date('2026-12-05T12:00:00.000Z') };

  it('lists recent accepted event names by count and the active webhooks', async () => {
    const options = await newFlowTriggerOptions(senderOf(acme), acme.workspaceId, input);
    expect(options.recentEvents).toEqual([
      { name: 'guest.checkin.early_request', count: 4 },
      { name: 'guest.message.received', count: 1 },
    ]);
    // Only this webhook's live deliveries count: not console events, test events or other hooks.
    expect(options.webhooks).toEqual([
      {
        id: expect.stringMatching(/^whk_/),
        name: 'Booking engine',
        eventName: 'guest.checkin.early_request',
        receivedToday: 1,
      },
    ]);
  });

  it('leaves out events older than 7 days', async () => {
    const later = { ...input, now: new Date('2026-12-20T12:00:00.000Z') };
    const options = await newFlowTriggerOptions(senderOf(acme), acme.workspaceId, later);
    expect(options.recentEvents).toEqual([]);
  });

  it('never shows another organisation’s events or webhooks', async () => {
    const options = await newFlowTriggerOptions(senderOf(bravo), bravo.workspaceId, input);
    expect(options).toEqual({
      recentEvents: [{ name: 'bravo.secret.thing', count: 1 }],
      webhooks: [],
    });
    await expect(newFlowTriggerOptions(senderOf(bravo), acme.workspaceId, input)).rejects.toThrow(
      NotFound,
    );
  });

  it('needs flows:write', async () => {
    await expect(
      newFlowTriggerOptions(senderOf(acme, 'viewer'), acme.workspaceId, input),
    ).rejects.toThrow(Forbidden);
  });
});
