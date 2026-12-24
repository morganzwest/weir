// Connector tools of a connection that signs in with OAuth (D-300 to D-303), against the real
// migrations and the stub PMS MCP server acting as its own authorisation server: the engine
// refreshes a refused access token and saves the rotated tokens in its own transaction, a refused
// refresh marks the connection failed ("Reconnect"), and a `notifications/tools/list_changed` the
// server sends during a call asks for a re-sync of the connection.

import { randomBytes } from 'node:crypto';
import {
  beginMcpSignIn,
  completeMcpSignIn,
  createMcpConnection,
  type McpConnectionActor,
  signUpOwner,
  updateMcpTool,
} from '@weir/core';
import {
  closeDatabase,
  configureDatabase,
  type McpConnectionId,
  mcpConnections,
  type OrgId,
  runMigrations,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { McpError } from '@weir/mcp-client';
import { MCP_CONNECTION_COPY, type McpSyncConnectionJob, signUpSchema } from '@weir/schemas';
import { type PmsMcpStub, startPmsMcpStub, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storedConnectorTools } from './connectors/mcp-tools';

const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const REDIRECT = 'http://127.0.0.1:3000/api/connections/oauth/callback';
const ARGS = { from: '2026-12-10', to: '2026-12-12', building: 'Hoxton' };

let pg: TestPostgres;
let stub: PmsMcpStub;
let tenant: TenantCtx;
let ws: WorkspaceId;
let connectionId: McpConnectionId;
const changes: McpSyncConnectionJob[] = [];
const tools = storedConnectorTools({
  vault,
  allowPrivate: true,
  onToolsListChanged: (target) => {
    changes.push(target);
  },
});

const rowOf = async () => {
  const [row] = await withTenant(tenant, (tx) =>
    tx.select().from(mcpConnections).where(eq(mcpConnections.id, connectionId)),
  );
  if (!row) throw new Error('connection gone');
  return row;
};

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  stub = await startPmsMcpStub({ oauth: {}, sse: true, listChanged: true });
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: 'owner@mcp-oauth-engine.example',
      password: 'correct horse battery staple',
      organisationName: 'Arvel OAuth',
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  ws = created.workspaceId as WorkspaceId;
  tenant = {
    orgId: created.orgId as OrgId,
    workspaceIds: [ws],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  const actor: McpConnectionActor = { tenant, role: 'owner' };
  const deps = { vault, allowPrivate: true };
  const connection = await createMcpConnection(
    actor,
    ws,
    {
      name: 'Property system',
      prefix: 'pms',
      url: stub.url,
      auth: { kind: 'oauth_authorization_code' },
    },
    deps,
  );
  connectionId = connection.id as McpConnectionId;
  const started = await beginMcpSignIn(
    actor,
    ws,
    connection.id,
    { redirectUri: REDIRECT, sessionId: 'session', orgSlug: 'arvel' },
    deps,
  );
  if (!started.ok) throw new Error(started.message);
  const back = await stub.oauth?.authorize(started.authorizationUrl);
  const done = await completeMcpSignIn(
    actor,
    ws,
    {
      pending: started.pending,
      state: back?.searchParams.get('state'),
      code: back?.searchParams.get('code'),
      sessionId: 'session',
    },
    deps,
  );
  expect(done.outcome).toBe('connected');
  await updateMcpTool(actor, ws, connection.id, 'get_availability', { enabled: true });
});

afterAll(async () => {
  await stub?.close();
  await closeDatabase();
  await pg?.stop();
});

const call = async () => {
  const tool = await tools.resolve(
    { orgId: tenant.orgId, workspaceId: ws },
    'pms.get_availability',
  );
  if (!tool) throw new Error('tool not resolved');
  return tools.call(tool, ARGS, {
    idempotencyKey: `run_x:check:${randomBytes(4).toString('hex')}`,
    signal: AbortSignal.timeout(10_000),
    now: () => Date.now(),
  });
};

describe('connector tools that sign in with OAuth (D-301, D-302)', () => {
  it('calls the tool with the access token and asks for a re-sync when the tools changed', async () => {
    const result = await call();
    expect(result.cached).toBe(false);
    expect(changes).toEqual([
      { orgId: tenant.orgId, workspaceId: ws, connectionId, trigger: 'tools_changed' },
    ]);
  });

  it('refreshes a refused access token and saves the rotated tokens', async () => {
    const before = (await rowOf()).configEnc;
    stub.oauth?.revokeAccessTokens();
    await call();
    expect((await rowOf()).configEnc).not.toBe(before);
    expect(stub.oauth?.tokenRequests.at(-1)).toEqual({ grant: 'refresh_token', ok: true });
    // The saved tokens are the ones the next call uses: no second refresh.
    const refreshes = stub.oauth?.tokenRequests.length;
    await call();
    expect(stub.oauth?.tokenRequests.length).toBe(refreshes);
  });

  it('marks the connection failed when the refresh is refused, without retrying the call', async () => {
    stub.oauth?.revokeAccessTokens();
    stub.oauth?.revokeRefreshTokens();
    const error = await call().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ code: 'auth', retryable: false });
    expect((error as McpError).message).toBe(MCP_CONNECTION_COPY.signInExpired);
    expect(await rowOf()).toMatchObject({
      status: 'failed',
      lastError: MCP_CONNECTION_COPY.signInExpired,
      signedInAt: null,
    });
  });
});
