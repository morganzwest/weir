// GET /v1/stream end to end (T1.7, FR-26, NFR-03, SEC-01, D-90): the api listening on a real port
// with the real hub, LISTEN connection, core services, gateway and Postgres (Testcontainers).
// Proves the acceptance (an event sent by curl reaches an open stream within 2 s), fan-out to every
// stream of the workspace, tenant filtering between organisations, Last-Event-ID resume, and that
// access is re-checked while a stream is open.

import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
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
import { type ApiKeyScope, signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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

let counter = 0;
async function newOwner(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `stream${counter}@arvel.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword: async (password) => `test-hash:${password.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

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

async function keyOf(created: SignUpCreated, scopes: ApiKeyScope[]) {
  return createApiKey(managerOf(created), created.workspaceId, { name: 'Stream test', scopes });
}

interface Frame {
  id?: string;
  event?: string;
  data?: unknown;
  comment?: string;
  at: number;
}

/** A minimal SSE client over fetch: collects frames until closed. */
class StreamClient {
  frames: Frame[] = [];
  status = 0;
  ended = false;
  private readonly abort = new AbortController();
  private buffer = '';

  static async open(url: string, headers: Record<string, string>): Promise<StreamClient> {
    const client = new StreamClient();
    const response = await fetch(url, { headers, signal: client.abort.signal });
    client.status = response.status;
    if (!response.ok || !response.body) {
      client.ended = true;
      client.frames.push({ data: await response.json(), at: Date.now() });
      return client;
    }
    void client.pump(response.body);
    return client;
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    const reader = body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let index = this.buffer.indexOf('\n\n');
        while (index >= 0) {
          const block = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 2);
          const frame: Frame = { at: Date.now() };
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) frame.comment = line.slice(1).trim();
            else if (line.startsWith('id: ')) frame.id = line.slice(4);
            else if (line.startsWith('event: ')) frame.event = line.slice(7);
            else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
          }
          this.frames.push(frame);
          index = this.buffer.indexOf('\n\n');
        }
      }
    } catch {
      // aborted
    } finally {
      this.ended = true;
    }
  }

  events(name?: string): Frame[] {
    return this.frames.filter((f) => f.event !== undefined && (!name || f.event === name));
  }

  close(): void {
    this.abort.abort();
  }
}

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const subjectId = (frame: Frame | undefined) =>
  (frame?.data as { subject?: { id?: string } } | undefined)?.subject?.id;

describe('GET /v1/stream against Postgres', () => {
  let pg: TestPostgres;
  let app: FastifyInstance;
  let base: string;
  let alpha: SignUpCreated;
  let beta: SignUpCreated;
  let alphaSender: string;
  let betaSender: string;
  let alphaReader: string;
  let betaReader: string;
  const clients: StreamClient[] = [];

  /** For the session tests: a cookie value maps to a user (Better Auth is exercised in E2E). */
  const sessions = new Map<string, { id: string; name: string }>();

  beforeAll(async () => {
    pg = await startPostgres({ migrate });
    process.env.DATABASE_URL = pg.appUrl;
    process.env.DATABASE_OWNER_URL = pg.ownerUrl;
    alpha = await newOwner('Arvel Hotels');
    beta = await newOwner('Beta Resorts');
    alphaSender = (await keyOf(alpha, ['events:write'])).secret;
    betaSender = (await keyOf(beta, ['events:write'])).secret;
    alphaReader = (await keyOf(alpha, ['runs:read'])).secret;
    betaReader = (await keyOf(beta, ['runs:read', 'ledger:read'])).secret;
    sessions.set('alpha-session', { id: alpha.userId, name: 'Morgan West' });

    app = await buildServer({
      logger,
      sessionAuth: { baseUrl: 'http://console.test', secret: 'x'.repeat(32) },
      streamLimits: { revalidateMs: 300, perPrincipal: 3 },
      deps: {
        session: async (cookie) => {
          const user = sessions.get(cookie.replace(/^session=/, ''));
          return user ? { user, expiresAt: new Date(Date.now() + 3_600_000) } : null;
        },
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
  });

  afterAll(async () => {
    await app?.close();
    await closeDatabase();
    await pg?.stop();
  });

  const open = async (secret: string, query = '', headers: Record<string, string> = {}) => {
    const client = await StreamClient.open(`${base}/v1/stream${query}`, {
      authorization: `Bearer ${secret}`,
      ...headers,
    });
    clients.push(client);
    return client;
  };

  const send = async (secret: string, name = 'guest.checkin.early_request') => {
    const response = await fetch(`${base}/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, data: { reservationId: 'AA-24811' } }),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { event: { id: string } };
    return { id: body.event.id, sentAt: Date.now() };
  };

  it('delivers an event sent by curl to an open stream within 2 s (NFR-03)', async () => {
    const stream = await open(alphaReader, '?topics=events');
    expect(stream.status).toBe(200);
    await until(() => stream.events('ready').length === 1);
    expect(stream.events('ready')[0]?.data).toMatchObject({
      workspaceId: alpha.workspaceId,
      topics: ['events'],
      resumed: false,
    });

    const { id, sentAt } = await send(alphaSender);
    await until(() => stream.events('events').length === 1, 2_000);
    const frame = stream.events('events')[0];
    expect(subjectId(frame)).toBe(id);
    expect(frame?.data).toMatchObject({ type: 'event.received', subject: { kind: 'event' } });
    expect((frame?.at ?? Number.POSITIVE_INFINITY) - sentAt).toBeLessThan(2_000);
  });

  it('fans out to every stream of the workspace and never to another organisation', async () => {
    const a1 = await open(alphaReader, '?topics=events');
    const a2 = await open(alphaReader, '?topics=events,runs');
    const b = await open(betaReader, '?topics=events,ledger');
    await until(() => [a1, a2, b].every((s) => s.events('ready').length === 1));

    const fromAlpha = await send(alphaSender);
    await until(() => a1.events('events').length === 1 && a2.events('events').length === 1);
    const fromBeta = await send(betaSender);
    await until(() => b.events('events').length === 1 && b.events('ledger').length === 1);
    // Give a stray cross-tenant delivery time to arrive before asserting it did not.
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(a1.events('events').map(subjectId)).toEqual([fromAlpha.id]);
    expect(a2.events('events').map(subjectId)).toEqual([fromAlpha.id]);
    expect(b.events('events').map(subjectId)).toEqual([fromBeta.id]);
    expect(b.events('ledger').map(subjectId)).toEqual([fromBeta.id]);
  });

  it('resumes after Last-Event-ID with the entries missed while disconnected', async () => {
    const first = await open(alphaReader, '?topics=events');
    await until(() => first.events('ready').length === 1);
    const seen = await send(alphaSender);
    await until(() => first.events('events').length === 1);
    const lastId = first.events('events')[0]?.id ?? '';
    first.close();

    const missed1 = await send(alphaSender);
    const missed2 = await send(alphaSender);
    const resumed = await open(alphaReader, '?topics=events', { 'last-event-id': lastId });
    await until(() => resumed.events('events').length === 2);
    expect(resumed.events('ready')[0]?.data).toMatchObject({ resumed: true });
    expect(resumed.events('events').map(subjectId)).toEqual([missed1.id, missed2.id]);
    expect(resumed.events('events').map(subjectId)).not.toContain(seen.id);

    // The query parameter works the same for clients that cannot set headers.
    const viaQuery = await open(alphaReader, `?topics=events&lastEventId=${lastId}`);
    await until(() => viaQuery.events('events').length === 2);
  });

  it('refuses missing credentials, keys without a read scope and other workspaces', async () => {
    const none = await StreamClient.open(`${base}/v1/stream`, {});
    expect(none.status).toBe(401);
    expect(await open(alphaSender)).toMatchObject({ status: 403 });
    expect(await open(alphaReader, `?ws=${beta.workspaceId}`)).toMatchObject({ status: 404 });
    expect(await open(alphaReader, `?ws=${alpha.workspaceId}`)).toMatchObject({ status: 200 });
    expect(await open(alphaReader, '?topics=agents')).toMatchObject({ status: 400 });
    // runs:read grants events, runs and approvals but not the ledger topic.
    const narrowed = await open(alphaReader, '?topics=ledger,events');
    await until(() => narrowed.events('ready').length === 1);
    expect(narrowed.events('ready')[0]?.data).toMatchObject({ topics: ['events'] });
  });

  it('limits open streams per key', async () => {
    const key = (await keyOf(alpha, ['runs:read'])).secret;
    for (let i = 0; i < 3; i += 1) expect((await open(key)).status).toBe(200);
    const extra = await open(key);
    expect(extra.status).toBe(429);
    expect(extra.frames[0]?.data).toMatchObject({ code: 'too_many_requests' });
  });

  it('ends an open stream once its key is revoked', async () => {
    const { key, secret } = await keyOf(alpha, ['runs:read']);
    const stream = await open(secret);
    await until(() => stream.events('ready').length === 1);
    await revokeApiKey(managerOf(alpha), alpha.workspaceId, key.id);
    await until(() => stream.ended, 3_000);
  });

  it('accepts a console session for a workspace of its organisation only', async () => {
    const session = (ws: string, headers: Record<string, string> = {}) =>
      StreamClient.open(`${base}/v1/stream?ws=${ws}&topics=events`, {
        cookie: 'session=alpha-session',
        ...headers,
      }).then((client) => {
        clients.push(client);
        return client;
      });

    const own = await session(alpha.workspaceId, { 'sec-fetch-site': 'same-origin' });
    expect(own.status).toBe(200);
    await until(() => own.events('ready').length === 1);
    const { id } = await send(alphaSender);
    await until(() => own.events('events').some((f) => subjectId(f) === id), 2_000);

    expect((await session(beta.workspaceId)).status).toBe(404);
    expect((await session('ws_nope')).status).toBe(404);
    expect((await session(alpha.workspaceId, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await session(alpha.workspaceId, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    const signedOut = await StreamClient.open(`${base}/v1/stream?ws=${alpha.workspaceId}`, {
      cookie: 'session=unknown',
    });
    expect(signedOut.status).toBe(401);
    const noWorkspace = await StreamClient.open(`${base}/v1/stream`, {
      cookie: 'session=alpha-session',
    });
    expect(noWorkspace.status).toBe(400);

    // Signing out ends the open stream at the next re-check.
    sessions.delete('alpha-session');
    await until(() => own.ended, 3_000);
    sessions.set('alpha-session', { id: alpha.userId, name: 'Morgan West' });
  });

  it('ends open streams on shutdown so the server can close', async () => {
    const stream = await open(alphaReader);
    await until(() => stream.events('ready').length === 1);
    await app.liveHub.close();
    await until(() => stream.ended, 2_000);
    const refused = await open(alphaReader);
    expect(refused.status).toBe(503);
  });
});
