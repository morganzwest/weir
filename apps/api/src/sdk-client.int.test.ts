// The TypeScript SDK end to end (T5.6, D-186): a flow written with @weirlabs/sdk is published
// through the flow service, then the SDK's client publishes an event over real HTTP to the api
// (real core, gateway and Postgres in Testcontainers) and follows the run it started.

import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  closeDatabase,
  createApiKey,
  createFlow,
  type FlowActor,
  publishFlow,
  type SignUpCreated,
  signUpOwner,
} from '@weir/core';
import { signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { event, flow, WeirApiError, WeirClient } from '@weirlabs/sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from './server';

const migrateScript = fileURLToPath(
  new URL('../../../packages/db/scripts/migrate.ts', import.meta.url),
);

async function migrate(ownerUrl: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', migrateScript], {
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}

const EVENT = 'sdk.welcome.requested';

/** The flow under test, written with the SDK. */
const welcome = flow(
  {
    name: 'SDK welcome',
    trigger: event(EVENT),
    idempotencyKey: (e) => e.data?.reservationId,
  },
  ({ event: e, step }) => {
    step.sleep('Wait until the evening', '6h');
    step.emit('Ask for a welcome message', {
      event: 'guest.reply.requested',
      data: { reservationId: e.data?.reservationId },
    });
  },
);

describe('@weirlabs/sdk client against the api and Postgres', () => {
  let pg: TestPostgres;
  let app: FastifyInstance;
  let owner: SignUpCreated;
  let client: WeirClient;

  beforeAll(async () => {
    pg = await startPostgres({ migrate });
    process.env.DATABASE_URL = pg.appUrl;
    process.env.DATABASE_OWNER_URL = pg.ownerUrl;
    const result = await signUpOwner(
      signUpSchema.parse({
        name: 'Morgan West',
        email: 'owner@arvel.example',
        password: 'correct horse battery staple',
        organisationName: 'Arvel Hotels',
        terms: true,
      }),
      { hashPassword: async (password) => `test-hash:${password.length}` },
    );
    if (result.kind !== 'created') throw new Error('sign-up failed');
    owner = result;
    const actor: FlowActor = {
      tenant: {
        orgId: owner.orgId,
        workspaceIds: [owner.workspaceId],
        userId: owner.userId,
        actor: { kind: 'human', id: owner.userId, label: 'Morgan West' },
      },
      role: 'owner',
    };
    const created = await createFlow(actor, owner.workspaceId, {
      name: welcome.name,
      draft: welcome.toDefinition() as Parameters<typeof createFlow>[2]['draft'],
    });
    await publishFlow(actor, owner.workspaceId, created.id, {
      expectedRevision: created.draftRevision,
      note: 'Written with the SDK',
    });
    const { secret } = await createApiKey(actor, owner.workspaceId, {
      name: 'SDK integration',
      scopes: ['events:write', 'runs:read', 'runs:write'],
    });

    app = await buildServer({ logger: createLogger({ serviceName: 'sdk-int', level: 'warn' }) });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    client = new WeirClient({ apiKey: secret, baseUrl: `http://127.0.0.1:${port}` });
  });

  afterAll(async () => {
    await app?.close();
    await closeDatabase();
    await pg?.stop();
  });

  it('publishes an event, gets the run it started and cancels it', async () => {
    const accepted = await client.events.publish(
      { name: EVENT, data: { reservationId: 'AA-24811' } },
      { idempotencyKey: 'AA-24811:welcome' },
    );
    expect(accepted.event).toMatchObject({ name: EVENT, status: 'accepted', hop: 0 });
    expect(accepted.runs).toHaveLength(1);
    const runId = accepted.runs[0]?.id as string;

    const run = await client.runs.get(runId);
    expect(run).toMatchObject({
      id: runId,
      flowName: 'SDK welcome',
      flowVersion: 1,
      eventId: accepted.event.id,
      eventName: EVENT,
    });
    expect(['queued', 'running', 'waiting']).toContain(run.status);

    const listed = await client.runs.list({ flowId: run.flowId });
    expect(listed.items.map((r) => r.id)).toEqual([runId]);

    expect(await client.runs.cancel(runId)).toEqual({ runId, status: 'cancelled' });
    expect((await client.runs.get(runId)).status).toBe('cancelled');
  });

  it('maps problem details to WeirApiError', async () => {
    const duplicate = await client.events
      .publish(
        { name: EVENT, data: { reservationId: 'AA-24811' } },
        { idempotencyKey: 'AA-24811:welcome' },
      )
      .catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(WeirApiError);
    expect(duplicate).toMatchObject({ status: 422, code: 'gateway_blocked' });

    const missing = await client.runs
      .get('run_01kbqz3t5ee8j9w0r5w1y2z3a4')
      .catch((error: unknown) => error);
    expect(missing).toMatchObject({ status: 404, code: 'not_found' });
  });
});
