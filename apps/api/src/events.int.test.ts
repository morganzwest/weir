// POST /v1/events end to end (SPEC §8, FR-20..24, SEC-04, D-86, D-87): the api with the real core
// services, gateway and Postgres (Testcontainers). Proves the T1.6 acceptance: the curl example
// works, a wrong scope is 403 and a revoked key is 401.
//
// apps/api reaches the database only through core and the gateway (CONVENTIONS §2), so this test
// configures the pools through DATABASE_URL and applies migrations with the db package's script.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  type ApiKeyManager,
  closeDatabase,
  createApiKey,
  revokeApiKey,
  type SignUpCreated,
  signUpOwner,
} from '@weir/core';
import { problemDetailsSchema, publishEventAcceptedSchema, signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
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

const logger = createLogger({ serviceName: 'weir-api-int-test', level: 'warn' });

function managerOf(created: SignUpCreated): ApiKeyManager {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role: 'owner',
  };
}

describe('POST /v1/events against Postgres', () => {
  let pg: TestPostgres;
  let app: FastifyInstance;
  let owner: SignUpCreated;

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
    app = await buildServer({ logger });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await closeDatabase();
    await pg?.stop();
  });

  const curl = (secret: string, idempotencyKey = 'AA-24811:early') =>
    app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      payload: JSON.stringify({
        name: 'guest.checkin.early_request',
        data: {
          reservationId: 'AA-24811',
          guestName: 'Amelia Hart',
          requestedTime: '12:30',
          conversationId: 'conv_1',
        },
      }),
    });

  it('accepts the curl example, then blocks the same idempotency key as a duplicate', async () => {
    const { key, secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Guest chat widget',
      scopes: ['events:write'],
    });

    const accepted = await curl(secret);
    expect(accepted.statusCode).toBe(202);
    const body = publishEventAcceptedSchema.parse(accepted.json());
    expect(body.event).toMatchObject({
      orgId: owner.orgId,
      workspaceId: owner.workspaceId,
      name: 'guest.checkin.early_request',
      status: 'accepted',
      hop: 0,
      idempotencyKey: 'AA-24811:early',
      source: { kind: 'api', id: key.id, label: `API key ${key.prefix}` },
    });
    expect(body.runs).toEqual([]);
    expect(body.checks.map((c) => [c.k, c.ok])).toEqual([
      ['Authentication', true],
      ['Schema', true],
      ['Permission', true],
      ['Budget', true],
      ['Rate limit', true],
      ['Hop limit', true],
      ['Agent chain', true],
      ['Idempotency', true],
    ]);
    expect(body.checks[0]?.d).toBe('API key');

    const duplicate = await curl(secret);
    expect(duplicate.statusCode).toBe(422);
    const problem = problemDetailsSchema.parse(duplicate.json());
    expect(problem).toMatchObject({
      code: 'gateway_blocked',
      duplicateOf: body.event.id,
    });
    expect(problem.eventId).toMatch(/^evt_/);
    expect(problem.eventId).not.toBe(body.event.id);
    expect(problem.checks?.at(-1)).toEqual({
      k: 'Idempotency',
      ok: false,
      d: `Duplicate of ${body.event.id}`,
    });

    const fresh = await curl(secret, 'AA-24811:early:2');
    expect(fresh.statusCode).toBe(202);
  });

  it('refuses a key without events:write with 403', async () => {
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Reporting export',
      scopes: ['ledger:read', 'runs:read'],
    });
    const response = await curl(secret, 'scope-test');
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: 'forbidden',
      detail: 'This API key does not have the events:write scope.',
    });
  });

  it('refuses a revoked key with 401 from the moment it is revoked', async () => {
    const { key, secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Old staging key',
      scopes: ['events:write'],
    });
    expect((await curl(secret, 'revoke-1')).statusCode).toBe(202);
    await revokeApiKey(managerOf(owner), owner.workspaceId, key.id);
    const response = await curl(secret, 'revoke-2');
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer realm="weir", error="invalid_token"');
    expect(response.json()).toMatchObject({
      code: 'unauthorized',
      detail: 'This API key has been revoked. Create a new key in Developers > API keys.',
    });
  });

  it('limits each key with a token bucket and answers 429 with Retry-After (FR-22 #5, D-131)', async () => {
    await pg.psql(
      `update policies set source_rate_limit = 2 where workspace_id = '${owner.workspaceId}'`,
    );
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Noisy integration',
      scopes: ['events:write'],
    });
    const first = await curl(secret, 'rate-1');
    expect(first.statusCode).toBe(202);
    expect(first.headers).toMatchObject({ 'ratelimit-limit': '2', 'ratelimit-remaining': '1' });
    expect((await curl(secret, 'rate-2')).statusCode).toBe(202);

    const limited = await curl(secret, 'rate-3');
    expect(limited.statusCode).toBe(429);
    const problem = problemDetailsSchema.parse(limited.json());
    expect(problem).toMatchObject({
      code: 'rate_limited',
      status: 429,
      detail: 'Rate limit reached for this API key: 2 events per minute',
    });
    expect(problem.eventId).toMatch(/^evt_/);
    // One token refills in 30 seconds at 2 per minute.
    expect(problem.retryAfter).toBeGreaterThanOrEqual(29);
    expect(problem.retryAfter).toBeLessThanOrEqual(30);
    expect(limited.headers['retry-after']).toBe(String(problem.retryAfter));
    expect(limited.headers['ratelimit-remaining']).toBe('0');

    // Another key of the workspace is not affected.
    const { secret: other } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Quiet integration',
      scopes: ['events:write'],
    });
    expect((await curl(other, 'rate-4')).statusCode).toBe(202);
    await pg.psql(
      `update policies set source_rate_limit = 300 where workspace_id = '${owner.workspaceId}'`,
    );
  });

  it('refuses an unknown key with 401', async () => {
    const response = await curl(`cdt_${'0'.repeat(40)}`, 'unknown');
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'unauthorized' });
  });
});
