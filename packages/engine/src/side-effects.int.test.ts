// Record, http and message steps through the real advancer, gateway and database (BUILD_PLAN
// T2.5, SPEC §6.3, §7.3, SEC-03, D-17, D-106): the side-effect key reaches connectors, services and
// channels as `runId:nodeId:firstAttempt` (the same key for automatic retries and for an interrupted
// attempt that runs again, ADR 0007); stored connections are opened with the vault in the run's
// tenant only; the webchat channel stores one message per key.

import { randomBytes } from 'node:crypto';
import {
  type ConnectionId,
  closeDatabase,
  configureDatabase,
  connections,
  conversationMessages,
  newId,
  runMigrations,
  runs,
  steps as stepRows,
  withTenant,
} from '@weir/db';
import { connectionSecretPurpose, QUEUE_NAMES, STEP_CONFLICT_COPY } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider, type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createWebchatAdapter } from './channels';
import { CONNECTION_COPY, ConnectionError, storedConnections } from './connection-store';
import {
  type Connector,
  ConnectorError,
  type ConnectorRequest,
  createConnectorRegistry,
} from './connectors';
import { createHttpHandler, HTTP_COPY } from './handlers/http';
import { createMessageHandler } from './handlers/message';
import { createRecordHandler } from './handlers/record';
import { type HttpRequest, type HttpTransport, HttpTransportError } from './http/transport';
import {
  drain,
  FakeQueue,
  linearFlow,
  makeTenant,
  publishFlow,
  runOf,
  stepsOf,
  type Tenant,
  trigger,
} from './test/harness';
import type { EngineDeps, HandlerRegistry } from './types';

let pg: TestPostgres;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
let queue: FakeQueue;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));

const deps = (handlers: HandlerRegistry): EngineDeps => ({
  clock,
  random: () => 0.5,
  handlers,
  queue,
});

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

beforeEach(() => {
  clock.set('2026-12-05T10:00:00.000Z');
  queue = new FakeQueue(clock);
});

/** Stores a connection the way the core service does (sealed for its own ID). */
async function storeConnection(
  t: Tenant,
  headers: Record<string, string>,
  sealWith: Vault = vault,
): Promise<ConnectionId> {
  const id = newId('conn');
  const configEnc = await sealWith.encrypt(
    { orgId: t.orgId, purpose: connectionSecretPurpose(id) },
    JSON.stringify({ headers }),
  );
  await withTenant(t.ctx, (tx) =>
    tx.insert(connections).values({
      id,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'Payments',
      baseUrl: 'https://api.payments.example/v1',
      headerNames: Object.keys(headers),
      configEnc,
    }),
  );
  return id;
}

describe('side-effect key contract (SPEC §7.3)', () => {
  it('forwards runId:nodeId:firstAttempt to the connector, the same for a retry', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'n7',
          name: 'Update arrival time',
          type: 'record',
          cfg: {
            connector: 'crm',
            op: 'update',
            object: 'contact',
            key: '{{ event.data.reservationId }}',
            fields: { arrivalTime: '{{ event.data.requestedTime }}' },
          },
        },
      ]),
    );
    const requests: ConnectorRequest[] = [];
    const op = async (request: ConnectorRequest) => {
      requests.push(request);
      if (requests.length === 1) {
        throw new ConnectorError('CRM is busy.', { retryable: true });
      }
      return { found: true, record: { contactId: request.key } };
    };
    const crm: Connector = {
      id: 'crm',
      label: 'CRM',
      objects: ['contact'],
      get: op,
      create: op,
      update: op,
      delete: op,
    };
    const [runId] = await trigger(t, clock, queue, {
      reservationId: 'AA-24811',
      requestedTime: '12:00',
    });
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps({ record: createRecordHandler({ crm }) }), { untilIdle: true });

    expect(requests.map((r) => r.idempotencyKey)).toEqual([`${runId}:n7:1`, `${runId}:n7:1`]);
    expect(requests[1]).toMatchObject({
      tenant: { orgId: t.orgId, workspaceId: t.ws },
      key: 'AA-24811',
      fields: { arrivalTime: '12:00' },
    });
    expect(await runOf(t, runId)).toMatchObject({ status: 'completed' });
    const [step] = await stepsOf(t, runId);
    expect(step).toMatchObject({
      status: 'completed',
      attempt: 2,
      output: { contactId: 'AA-24811', updated: true },
    });
  });

  it('runs the seeded check-in lookup and update against the PMS stub', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'n2',
          name: 'Look up reservation',
          type: 'record',
          cfg: {
            connector: 'pms',
            op: 'get',
            object: 'reservation',
            key: '{{ event.data.reservationId }}',
          },
        },
        {
          id: 'n7',
          name: 'Update arrival time',
          type: 'record',
          cfg: {
            connector: 'pms',
            op: 'update',
            object: 'reservation',
            key: '{{ steps["Look up reservation"].reservationId }}',
            fields: { arrivalTime: '{{ event.data.requestedTime }}' },
          },
        },
      ]),
    );
    const [runId] = await trigger(t, clock, queue, {
      reservationId: 'AA-24847',
      requestedTime: '11:30',
    });
    if (!runId) throw new Error('no run');
    const handlers = { record: createRecordHandler(createConnectorRegistry()) };
    await drain(queue, clock, deps(handlers), { untilIdle: true });
    const steps = await stepsOf(t, runId);
    expect(steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['n2', 'completed'],
      ['n7', 'completed'],
    ]);
    expect(steps[0]?.output).toMatchObject({
      found: true,
      unit: 'Old Street 6.01',
      apartmentReady: false,
    });
    expect(steps[1]?.output).toMatchObject({ updated: true, arrivalTime: '11:30' });
  });

  it('sends one Idempotency-Key through a timeout and an outage, with the decrypted credentials', async () => {
    const t = await makeTenant();
    const connectionId = await storeConnection(t, { Authorization: 'Bearer sk_live_secret' });
    await publishFlow(
      t,
      linearFlow(
        [
          {
            id: 'n5',
            name: 'Issue refund via payment provider',
            type: 'http',
            cfg: {
              method: 'POST',
              url: 'https://api.payments.example/v1/refunds',
              connectionId,
              headers: { 'Content-Type': 'application/json' },
              body: '{"reservationId":"{{ event.data.reservationId }}","amount":90}',
            },
          },
        ],
        { retries: 2 },
      ),
    );
    const sent: HttpRequest[] = [];
    const transport: HttpTransport = {
      async send(request) {
        sent.push(request);
        // The service may have applied the first request; the second meets an outage.
        if (sent.length === 1) throw new HttpTransportError('timeout', 'No answer in time.');
        return sent.length === 2
          ? { status: 503, headers: {}, body: '' }
          : { status: 201, headers: { 'content-type': 'application/json' }, body: '{"id":"re_1"}' };
      },
    };
    const [runId] = await trigger(t, clock, queue, { reservationId: 'AA-24811' });
    if (!runId) throw new Error('no run');
    const http = createHttpHandler({ connections: storedConnections(vault), transport });
    await drain(queue, clock, deps({ http }), { untilIdle: true });

    expect(sent.map((r) => r.headers['Idempotency-Key'])).toEqual([
      `${runId}:n5:1`,
      `${runId}:n5:1`,
      `${runId}:n5:1`,
    ]);
    expect(new Set(sent.map((r) => r.body)).size).toBe(1);
    expect(sent[1]?.headers.Authorization).toBe('Bearer sk_live_secret');
    expect(await runOf(t, runId)).toMatchObject({ status: 'completed' });
    const [step] = await stepsOf(t, runId);
    expect(step?.output).toMatchObject({ status: 201, body: { id: 're_1' } });
    // Nothing the run stored contains the credential.
    expect(JSON.stringify(step)).not.toContain('sk_live_secret');
  });

  describe('a 409 to a repeated key (ADR 0007)', () => {
    /** Runs one HTTP step whose attempts meet `answers` in turn: a status, or a lost request. */
    async function refundRun(answers: (number | HttpTransportError)[], retries: number) {
      const t = await makeTenant();
      await publishFlow(
        t,
        linearFlow(
          [
            {
              id: 'n5',
              name: 'Issue refund',
              type: 'http',
              cfg: { method: 'POST', url: 'https://api.payments.example/v1/refunds' },
            },
          ],
          { retries },
        ),
      );
      const keys: (string | undefined)[] = [];
      const transport: HttpTransport = {
        async send(request) {
          const answer = answers[keys.length];
          keys.push(request.headers['Idempotency-Key']);
          if (answer === undefined) throw new Error('unexpected request');
          if (typeof answer !== 'number') throw answer;
          return { status: answer, headers: {}, body: '' };
        },
      };
      const [runId] = await trigger(t, clock, queue, {});
      if (!runId) throw new Error('no run');
      const http = createHttpHandler({ connections: storedConnections(vault), transport });
      const work = () => drain(queue, clock, deps({ http }), { untilIdle: true });
      await work();
      const result = async () => ({
        run: await runOf(t, runId),
        step: (await stepsOf(t, runId))[0],
      });
      return { t, runId, keys, work, result };
    }
    const timedOut = () =>
      new HttpTransportError('timeout', 'No answer in time.', { maybeApplied: true });
    const notFound = () => new HttpTransportError('dns', 'The host could not be found.');

    it('is retried after a timeout, also when an attempt in between never got there', async () => {
      const { runId, keys, result } = await refundRun([timedOut(), 409, notFound(), 409, 201], 4);
      const { run, step } = await result();
      expect(run.status).toBe('completed');
      expect(step).toMatchObject({ status: 'completed', attempt: 5, output: { status: 201 } });
      expect(new Set(keys)).toEqual(new Set([`${runId}:n5:1`]));
    });

    it.each([
      ['a first attempt', [409], 1],
      ['an attempt that never reached the service', [notFound(), 409], 2],
    ])('is final after %s', async (_name, answers, attempt) => {
      const { result } = await refundRun(answers, 3);
      const { run, step } = await result();
      expect(run.status).toBe('failed');
      expect(step).toMatchObject({ status: 'failed', attempt, error: HTTP_COPY.refused(409) });
    });

    it("stops at the step's limit, and a manual retry starts over with a new key", async () => {
      const { t, runId, keys, work, result } = await refundRun([503, 409, 409, 409], 2);
      const failed = await result();
      expect(failed.run).toMatchObject({
        status: 'failed',
        error: `Issue refund: ${STEP_CONFLICT_COPY}`,
      });
      expect(failed.step).toMatchObject({ status: 'failed', attempt: 3 });

      // What "Retry from failed step" (packages/core retryRun, FR-75) leaves behind.
      await withTenant(t.ctx, async (tx) => {
        await tx
          .update(stepRows)
          .set({
            status: 'retrying',
            firstAttempt: 4,
            resumeAt: clock.now().toISOString(),
            endedAt: null,
          })
          .where(and(eq(stepRows.runId, runId), eq(stepRows.nodeId, 'n5')));
        await tx
          .update(runs)
          .set({ status: 'queued', error: null, endedAt: null })
          .where(eq(runs.id, runId));
      });
      await queue.send(null, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
      await work();

      // No earlier attempt sent this key, so the 409 is a real conflict.
      expect(keys).toEqual([`${runId}:n5:1`, `${runId}:n5:1`, `${runId}:n5:1`, `${runId}:n5:4`]);
      expect((await result()).step).toMatchObject({
        status: 'failed',
        attempt: 4,
        error: HTTP_COPY.refused(409),
      });
    });
  });

  it.each([
    ['..', HTTP_COPY.dotSegment('event.data.reservationId')],
    ['.', HTTP_COPY.dotSegment('event.data.reservationId')],
    ['..\\..\\admin', HTTP_COPY.encodedSeparator('Payments')],
    ['../../admin', HTTP_COPY.encodedSeparator('Payments')],
  ])(
    'fails the run without sending when the value %s would move the URL (D-113)',
    async (reservationId, error) => {
      const t = await makeTenant();
      const connectionId = await storeConnection(t, { Authorization: 'Bearer sk_live_secret' });
      await publishFlow(
        t,
        linearFlow([
          {
            id: 'n5',
            name: 'Release the hold',
            type: 'http',
            cfg: {
              method: 'DELETE',
              url: 'https://api.payments.example/v1/reservations/{{ event.data.reservationId }}/holds',
              connectionId,
            },
          },
        ]),
      );
      const sent: HttpRequest[] = [];
      const transport: HttpTransport = {
        async send(request) {
          sent.push(request);
          return { status: 204, headers: {}, body: '' };
        },
      };
      const [runId] = await trigger(t, clock, queue, { reservationId });
      if (!runId) throw new Error('no run');
      const http = createHttpHandler({ connections: storedConnections(vault), transport });
      await drain(queue, clock, deps({ http }), { untilIdle: true });

      expect(sent).toHaveLength(0);
      expect(await runOf(t, runId)).toMatchObject({ status: 'failed' });
      const steps = await stepsOf(t, runId);
      // Not retryable: one attempt only, and its error names the path or connection, not the value.
      expect(steps).toHaveLength(1);
      expect(steps[0]?.error).toBe(error);
      expect(steps[0]?.error).not.toMatch(/admin|\.\./);
    },
  );

  it('stores one webchat message per key, linked to the run and step', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'n4',
          name: "Send on guest's channel",
          type: 'message',
          cfg: {
            channel: 'conversation',
            to: '{{ event.data.conversationId }}',
            template: 'Thanks {{ event.data.firstName }}, your room is ready.',
          },
        },
      ]),
    );
    const [runId] = await trigger(t, clock, queue, {
      conversationId: 'conv_9',
      firstName: 'Amelia',
    });
    if (!runId) throw new Error('no run');
    const message = createMessageHandler({ webchat: createWebchatAdapter() });
    await drain(queue, clock, deps({ message }), { untilIdle: true });

    const rows = await withTenant(t.ctx, (tx) => tx.select().from(conversationMessages));
    expect(rows).toEqual([
      expect.objectContaining({
        conversationId: 'conv_9',
        channel: 'webchat',
        direction: 'outbound',
        body: 'Thanks Amelia, your room is ready.',
        runId,
        nodeId: 'n4',
        idempotencyKey: `${runId}:n4:1`,
        test: false,
      }),
    ]);
    const [step] = await stepsOf(t, runId);
    expect(step?.output).toEqual({ delivered: true, channel: 'webchat', messageId: rows[0]?.id });

    // An interrupted attempt that runs again with the same key sends nothing new.
    const adapter = createWebchatAdapter();
    const again = await adapter.send({
      tenant: { orgId: t.orgId, workspaceId: t.ws },
      to: 'conv_9',
      text: 'Thanks Amelia, your room is ready.',
      idempotencyKey: `${runId}:n4:1`,
      runId,
      nodeId: 'n4',
      test: false,
      now: clock.now(),
      signal: new AbortController().signal,
    });
    expect(again).toEqual({ messageId: rows[0]?.id, duplicate: true });
    expect(await withTenant(t.ctx, (tx) => tx.select().from(conversationMessages))).toHaveLength(1);
  });

  it('writes one webchat row when two attempts send with the same key at once (D-106)', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'n4',
          name: 'Reply',
          type: 'message',
          cfg: { channel: 'conversation', to: 'conv_race', template: 'Hello' },
        },
      ]),
    );
    // A real run (the message row references it); the step itself is not drained here.
    const [runId] = await trigger(t, clock, queue, {});
    if (!runId) throw new Error('no run');
    const adapter = createWebchatAdapter();
    const send = (text: string) =>
      adapter.send({
        tenant: { orgId: t.orgId, workspaceId: t.ws },
        to: 'conv_race',
        text,
        idempotencyKey: `${runId}:n4:1`,
        runId,
        nodeId: 'n4',
        test: false,
        now: clock.now(),
        signal: new AbortController().signal,
      });
    const results = await Promise.all([send('First'), send('Second')]);
    expect(results.map((r) => r.duplicate).sort()).toEqual([false, true]);
    expect(results[0]?.messageId).toBe(results[1]?.messageId);
    const rows = await withTenant(t.ctx, (tx) => tx.select().from(conversationMessages));
    expect(rows).toHaveLength(1);
  });
});

describe('stored connections (SEC-03, D-106)', () => {
  it('opens credentials only in the connection workspace', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const id = await storeConnection(a, { 'X-Api-Key': 'key_123' });
    const resolver = storedConnections(vault);
    expect(await resolver.resolve({ orgId: a.orgId, workspaceId: a.ws }, id)).toEqual({
      id,
      name: 'Payments',
      baseUrl: 'https://api.payments.example/v1',
      headers: { 'X-Api-Key': 'key_123' },
    });
    expect(await resolver.resolve({ orgId: b.orgId, workspaceId: b.ws }, id)).toBeNull();
    expect(
      await resolver.resolve({ orgId: a.orgId, workspaceId: a.ws }, 'conn_sms_gateway'),
    ).toBeNull();
    expect(await resolver.resolve({ orgId: a.orgId, workspaceId: a.ws }, newId('conn'))).toBeNull();
  });

  it('cannot open a value sealed for another row or with another key', async () => {
    const t = await makeTenant();
    const id = await storeConnection(t, { 'X-Api-Key': 'key_123' });
    // Copy the sealed value onto another connection: its purpose no longer matches.
    const other = await storeConnection(t, { 'X-Api-Key': 'other' });
    const [row] = await withTenant(t.ctx, (tx) =>
      tx
        .select({ configEnc: connections.configEnc })
        .from(connections)
        .where(eq(connections.id, id)),
    );
    await withTenant(t.ctx, (tx) =>
      tx
        .update(connections)
        .set({ configEnc: row?.configEnc ?? '' })
        .where(eq(connections.id, other)),
    );
    const error = await storedConnections(vault)
      .resolve({ orgId: t.orgId, workspaceId: t.ws }, other)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({
      retryable: false,
      message: CONNECTION_COPY.unreadable('Payments'),
    });
    expect(String((error as Error).message)).not.toContain('key_123');

    const otherKey = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
    await expect(
      storedConnections(otherKey).resolve({ orgId: t.orgId, workspaceId: t.ws }, id),
    ).rejects.toMatchObject({ retryable: false });
  });

  it('retries later when no key is configured', async () => {
    const t = await makeTenant();
    const id = await storeConnection(t, { 'X-Api-Key': 'key_123' });
    const missing: Vault = {
      encrypt: async () => {
        throw new VaultError('vault_unavailable', 'Set WEIR_KEK_LOCAL_FILE to the key file path.');
      },
      decrypt: async () => {
        throw new VaultError('vault_unavailable', 'Set WEIR_KEK_LOCAL_FILE to the key file path.');
      },
    };
    await expect(
      storedConnections(missing).resolve({ orgId: t.orgId, workspaceId: t.ws }, id),
    ).rejects.toMatchObject({ retryable: true, message: CONNECTION_COPY.unavailable });
  });
});
