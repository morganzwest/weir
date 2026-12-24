// The workspace MCP server end to end (SPEC FR-111, FR-33, D-13, D-41, D-164): the api on a real
// port with the real core services, gateway and Postgres (Testcontainers), driven by the official
// MCP SDK client over Streamable HTTP. Proves the T7.8 acceptance: an MCP client lists the
// contracts the key may call and calls guest_checkin_early_request, and the event is stored with
// source MCP.

import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type ApiKeyManager,
  authenticateApiKey,
  closeDatabase,
  createApiKey,
  getEventForKey,
  type SignUpCreated,
  seedSampleContracts,
  signUpOwner,
} from '@weir/core';
import { signUpSchema } from '@weir/schemas';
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

const logger = createLogger({ serviceName: 'weir-api-mcp-int-test', level: 'warn' });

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

const checkinArgs = {
  reservationId: 'AA-24811',
  guestName: 'Amelia Hart',
  requestedTime: '12:30',
  conversationId: 'conv_1',
};

describe('MCP server against Postgres', () => {
  let pg: TestPostgres;
  let app: FastifyInstance;
  let owner: SignUpCreated;
  let base: string;
  const clients: Client[] = [];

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
    await seedSampleContracts(managerOf(owner), owner.workspaceId, 'arvel');
    app = await buildServer({ logger });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await app?.close();
    await closeDatabase();
    await pg?.stop();
  });

  async function connect(secret: string, path = `/v1/mcp/${owner.workspaceId}`) {
    const client = new Client({ name: 'weir-int-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}${path}`), {
      requestInit: { headers: { Authorization: `Bearer ${secret}` } },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  it('lists the active contracts as tools and calls guest_checkin_early_request with source MCP', async () => {
    const { key, secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Claude Desktop',
      scopes: ['contracts:call', 'runs:read'],
    });
    const client = await connect(secret);
    expect(client.getServerVersion()).toEqual({
      name: 'weir',
      title: 'Weir',
      version: '1.0.0',
    });
    expect(client.getInstructions()).toMatch(/does not return the outcome of those runs/);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('guest_checkin_early_request');
    expect(names.every((n) => !n.includes('.'))).toBe(true);
    const checkin = tools.find((t) => t.name === 'guest_checkin_early_request');
    expect(checkin?.description).toMatch(/^Request early check-in\. /);
    expect(checkin?.description).toMatch(/returns the event ID, the correlation ID and the runs/);
    expect(checkin).toMatchObject({
      title: 'Request early check-in',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    });
    expect(checkin?.inputSchema).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['reservationId', 'conversationId']),
    });

    const result = await client.callTool({
      name: 'guest_checkin_early_request',
      arguments: checkinArgs,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as { status: string; eventId: string };
    expect(structured).toMatchObject({
      status: 'accepted',
      eventId: expect.stringMatching(/^evt_/),
    });

    const auth = await authenticateApiKey(secret, { now: () => new Date() });
    if (!auth.ok) throw new Error('key did not authenticate');
    const { event } = await getEventForKey(auth.key, structured.eventId);
    expect(event).toMatchObject({
      name: 'guest.checkin.early_request',
      status: 'accepted',
      source: { kind: 'mcp', id: key.id, label: `API key ${key.prefix}` },
    });
    expect(event.checks.find((c) => c.k === 'Permission')).toMatchObject({
      ok: true,
      d: 'MCP client token',
    });
  });

  it('also answers on /mcp/{workspace} and honours the key allow-list (D-41)', async () => {
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Check-in only',
      scopes: ['contracts:call'],
      contractNames: ['guest.checkin.early_request'],
    });
    const client = await connect(secret, `/mcp/${owner.workspaceId}`);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['guest_checkin_early_request']);
    await expect(client.callTool({ name: 'guest_issue_report', arguments: {} })).rejects.toThrow(
      /No tool named guest_issue_report/,
    );
  });

  it('returns the gateway reason with isError when a check blocks the call', async () => {
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Bad arguments',
      scopes: ['contracts:call'],
    });
    const client = await connect(secret);
    const result = await client.callTool({
      name: 'guest_checkin_early_request',
      arguments: { reservationId: 'AA-24811' },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: 'blocked',
      eventId: expect.stringMatching(/^evt_/),
    });
    const checks = (result.structuredContent as { checks: { k: string; ok: boolean | null }[] })
      .checks;
    expect(checks.find((c) => c.k === 'Schema')?.ok).toBe(false);
  });

  it('refuses missing keys, missing scopes, other workspaces and GET', async () => {
    const { secret: eventsOnly } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Events only',
      scopes: ['events:write'],
    });
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Valid',
      scopes: ['contracts:call'],
    });
    const init = (token?: string) => ({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const url = `${base}/v1/mcp/${owner.workspaceId}`;

    const missing = await fetch(url, init());
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer realm="weir"');

    expect((await fetch(url, init(eventsOnly))).status).toBe(403);

    const other = await fetch(`${base}/v1/mcp/ws_01jz0000000000000000000000`, init(secret));
    expect(other.status).toBe(403);
    expect(((await other.json()) as { detail: string }).detail).toMatch(/another workspace/);

    const get = await fetch(url, { headers: { authorization: `Bearer ${secret}` } });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
  });
});
