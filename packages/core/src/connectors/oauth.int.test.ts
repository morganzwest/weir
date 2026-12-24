// OAuth (sign in) for outbound MCP connections and the automatic re-sync (D-300 to D-303), against
// the real migrations and roles and the stub PMS MCP server acting as its own authorisation
// server: discovery, registration, PKCE, the binding of the pending sign-in, refreshing on a 401,
// a refused refresh ("Reconnect"), and re-syncs that write the ledger only when something changed.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type McpConnectionId,
  mcpConnections,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { createMcpTransport, McpError, type McpTransport } from '@weir/mcp-client';
import { MCP_CONNECTION_COPY, signUpSchema, ValidationFailed } from '@weir/schemas';
import { type PmsMcpStub, startPmsMcpStub, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  createMcpConnection,
  type McpConnectionActor,
  mcpSyncTargets,
  openMcpCredentials,
  syncMcpConnection,
  testMcpConnection,
  updateMcpTool,
} from './manage';
import { beginMcpSignIn, completeMcpSignIn, peekMcpSignIn } from './oauth';
import { loadConnectionView } from './query';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const REDIRECT = 'http://127.0.0.1:3000/api/connections/oauth/callback';
const SESSION = 'session-one';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `mcp-oauth${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName: 'Northquay Group',
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const actorOf = (created: SignUpCreated, role = 'owner'): McpConnectionActor => ({
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  },
  role,
});

describe('MCP connections that sign in with OAuth', () => {
  let pg: TestPostgres;
  let stub: PmsMcpStub;
  let pasted: PmsMcpStub;
  let acme: SignUpCreated;
  const real = createMcpTransport({ allowPrivate: true });
  const deps = (transport: McpTransport = real) => ({ vault, allowPrivate: true, transport });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    stub = await startPmsMcpStub({ oauth: {}, sse: true });
    pasted = await startPmsMcpStub({
      oauth: { registration: false, client: { id: 'weir-pasted', secret: 'pasted-secret-1' } },
    });
    acme = await signUp();
  });

  afterAll(async () => {
    await stub?.close();
    await pasted?.close();
    await closeDatabase();
    await pg?.stop();
  });

  const ledger = async (actor: McpConnectionActor, id: string) =>
    withTenant(actor.tenant, (tx) =>
      tx
        .select()
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.workspaceId, acme.workspaceId),
            eq(ledgerEntries.type, 'connection.updated'),
          ),
        ),
    ).then((rows) => rows.filter((r) => (r.subject as { id?: string }).id === id));

  const rowOf = async (actor: McpConnectionActor, id: string) => {
    const [row] = await withTenant(actor.tenant, (tx) =>
      tx
        .select()
        .from(mcpConnections)
        .where(eq(mcpConnections.id, id as McpConnectionId)),
    );
    if (!row) throw new Error('connection gone');
    return row;
  };

  /** Starts a sign-in, consents at the stub and returns the callback's parameters. */
  async function startAndConsent(actor: McpConnectionActor, id: string, server = stub) {
    const started = await beginMcpSignIn(
      actor,
      acme.workspaceId,
      id,
      { redirectUri: REDIRECT, sessionId: SESSION, orgSlug: 'nqg' },
      deps(),
    );
    if (!started.ok) throw new Error(started.message);
    const back = await server.oauth?.authorize(started.authorizationUrl);
    return {
      started,
      code: back?.searchParams.get('code') ?? '',
      state: back?.searchParams.get('state') ?? '',
    };
  }

  it('signs in with PKCE after registering Weir, binds the sign-in, and syncs the tools', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    const created = await createMcpConnection(
      actor,
      ws,
      {
        name: 'Property system',
        prefix: 'pms',
        url: stub.url,
        auth: { kind: 'oauth_authorization_code', clientId: '', scope: '' },
      },
      deps(),
    );
    expect(created).toMatchObject({ status: 'untested', signedInAt: null });
    // Before signing in, a test says so without calling the server.
    const early = await testMcpConnection(actor, ws, created.id, deps());
    expect(early).toMatchObject({ ok: false, message: MCP_CONNECTION_COPY.signInNeeded });

    const { started, code, state } = await startAndConsent(actor, created.id);
    const url = new URL(started.authorizationUrl);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('resource')).toBe(stub.url);
    expect(url.searchParams.get('scope')).toBe('pms.read');
    expect(stub.oauth?.registrations).toBe(1);
    expect(await peekMcpSignIn(started.pending, { vault })).toEqual({
      orgId: acme.orgId,
      orgSlug: 'nqg',
      workspaceId: ws,
      connectionId: created.id,
    });
    // The pending sign-in holds no readable secret.
    expect(started.pending).not.toContain(state);

    // Another session, a wrong state, a late return or a tampered cookie are refused.
    const input = { pending: started.pending, state, code, sessionId: SESSION };
    for (const wrong of [
      { ...input, sessionId: 'session-two' },
      { ...input, state: `${state}x` },
      { ...input, state: null },
      { ...input, pending: `${started.pending.slice(0, -2)}xx` },
    ]) {
      await expect(completeMcpSignIn(actor, ws, wrong, deps())).rejects.toBeInstanceOf(
        ValidationFailed,
      );
    }
    await expect(
      completeMcpSignIn(actor, ws, input, {
        ...deps(),
        now: () => new Date(Date.now() + 11 * 60_000),
      }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      completeMcpSignIn(actorOf(acme, 'builder'), ws, input, deps()),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const done = await completeMcpSignIn(actor, ws, input, deps());
    expect(done).toEqual({
      outcome: 'connected',
      message: 'Connected. The server lists 2 tools.',
      connectionId: created.id,
    });
    const row = await rowOf(actor, created.id);
    expect(row.status).toBe('connected');
    expect(row.signedInAt).not.toBeNull();
    // A code is used once; a refused one changes nothing.
    expect(await completeMcpSignIn(actor, ws, input, deps())).toMatchObject({
      outcome: 'failed',
      message: MCP_CONNECTION_COPY.signInRefused,
    });
    expect((await rowOf(actor, created.id)).status).toBe('connected');

    const credentials = await openMcpCredentials(vault, actor.tenant, created.id, row.configEnc);
    if (credentials.kind !== 'oauth_authorization_code' || !credentials.grant) {
      throw new Error('expected a grant');
    }
    const entries = await ledger(actor, created.id);
    expect(entries.map((e) => e.summary)).toEqual(
      expect.arrayContaining([
        'MCP connection “Property system” registered Weir with its authorisation server',
        'MCP connection “Property system” signed in',
        'MCP connection “Property system” tested',
      ]),
    );
    const text = JSON.stringify(entries);
    for (const secret of [
      credentials.grant.accessToken,
      credentials.grant.refreshToken ?? 'none',
      credentials.client?.secret ?? 'none',
      code,
      state,
    ]) {
      expect(text).not.toContain(secret);
    }

    // Signing in again reuses the client Weir registered.
    await startAndConsent(actor, created.id);
    expect(stub.oauth?.registrations).toBe(1);
  });

  it('re-syncs on schedule, writing the ledger only when something changed (D-302)', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    const [connection] = (await mcpSyncTargets()).filter((t) => t.workspaceId === ws);
    if (!connection) throw new Error('expected a sync target');
    const target = { ...connection, trigger: 'schedule' as const };
    const id = connection.connectionId as McpConnectionId;
    await updateMcpTool(actor, ws, id, 'get_availability', { enabled: true });

    const before = (await ledger(actor, id)).length;
    expect(await syncMcpConnection(target, deps())).toEqual({
      status: 'connected',
      changed: false,
    });
    expect((await ledger(actor, id)).length).toBe(before);

    // The server drops create_hold and lists a new tool.
    const changed: McpTransport = {
      async send(request) {
        const response = await real.send(request);
        if (!response.body.includes('"tools"')) return response;
        return {
          ...response,
          body: response.body.replace('"name":"create_hold"', '"name":"release_hold"'),
        };
      },
    };
    expect(await syncMcpConnection(target, deps(changed))).toEqual({
      status: 'connected',
      changed: true,
    });
    const view = await withTenant(actor.tenant, (tx) => loadConnectionView(tx, ws, id));
    expect(view?.tools.map((t) => [t.name, t.available, t.enabled])).toEqual([
      ['create_hold', false, false],
      ['get_availability', true, true],
      ['release_hold', true, false],
    ]);
    const entries = await ledger(actor, id);
    expect(entries.length).toBe(before + 1);
    expect(entries.at(-1)).toMatchObject({
      summary: 'MCP connection “Property system” synced',
      actor: { kind: 'system', id: 'mcp.sync' },
      payload: { trigger: 'schedule', added: 1, unavailable: 1 },
    });

    // A server that cannot be reached leaves the connection as it was until the next sync.
    const synced = (await rowOf(actor, id)).lastTestedAt;
    const down: McpTransport = {
      async send() {
        throw new McpError('network', 'The MCP server could not be reached.', { retryable: true });
      },
    };
    expect(await syncMcpConnection(target, deps(down))).toEqual({
      status: 'unreachable',
      changed: false,
    });
    const after = await rowOf(actor, id);
    expect(after.status).toBe('connected');
    expect(after.lastTestedAt).toBe(synced);
  });

  it('refreshes after a 401 and saves the rotated tokens; a refused refresh needs a reconnect', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    const [connection] = (await mcpSyncTargets()).filter((t) => t.workspaceId === ws);
    if (!connection) throw new Error('expected a sync target');
    const id = connection.connectionId as McpConnectionId;
    const sealedBefore = (await rowOf(actor, id)).configEnc;

    stub.oauth?.revokeAccessTokens();
    expect((await testMcpConnection(actor, ws, id, deps())).ok).toBe(true);
    expect((await rowOf(actor, id)).configEnc).not.toBe(sealedBefore);
    expect(stub.oauth?.tokenRequests.at(-1)).toEqual({ grant: 'refresh_token', ok: true });

    stub.oauth?.revokeAccessTokens();
    stub.oauth?.revokeRefreshTokens();
    const failed = await testMcpConnection(actor, ws, id, deps());
    expect(failed).toMatchObject({ ok: false, message: MCP_CONNECTION_COPY.signInExpired });
    expect(failed.connection).toMatchObject({ status: 'failed', signedInAt: null });
    expect((await ledger(actor, id)).map((e) => e.summary)).toContain(
      'MCP connection “Property system” sign-in expired',
    );
    expect((await mcpSyncTargets()).map((t) => t.connectionId)).not.toContain(id);

    // Reconnect: sign in again, and the connection is back.
    const { started, code, state } = await startAndConsent(actor, id);
    const done = await completeMcpSignIn(
      actor,
      ws,
      { pending: started.pending, state, code, sessionId: SESSION },
      deps(),
    );
    expect(done.outcome).toBe('connected');
  });

  it('uses a pasted client ID and secret, and reports a cancelled sign-in', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    const created = await createMcpConnection(
      actor,
      ws,
      {
        name: 'Pasted client',
        prefix: 'pasted',
        url: pasted.url,
        auth: {
          kind: 'oauth_authorization_code',
          clientId: 'weir-pasted',
          clientSecret: 'pasted-secret-1',
        },
      },
      deps(),
    );
    const { started, state } = await startAndConsent(actor, created.id, pasted);
    expect(pasted.oauth?.registrations).toBe(0);
    const cancelled = await completeMcpSignIn(
      actor,
      ws,
      { pending: started.pending, state, error: 'access_denied', sessionId: SESSION },
      deps(),
    );
    expect(cancelled).toEqual({
      outcome: 'cancelled',
      message: MCP_CONNECTION_COPY.signInCancelled,
      connectionId: created.id,
    });
    // Any other error is the authorisation server refusing, not the admin cancelling.
    const refused = await completeMcpSignIn(
      actor,
      ws,
      { pending: started.pending, state, error: 'invalid_scope', sessionId: SESSION },
      deps(),
    );
    expect(refused).toEqual({
      outcome: 'failed',
      message: MCP_CONNECTION_COPY.signInRefused,
      connectionId: created.id,
    });
    const again = await startAndConsent(actor, created.id, pasted);
    const done = await completeMcpSignIn(
      actor,
      ws,
      { pending: again.started.pending, state: again.state, code: again.code, sessionId: SESSION },
      deps(),
    );
    expect(done.outcome).toBe('connected');
  });

  it('refuses a secret without a client ID, and sign-in for other kinds', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    await expect(
      createMcpConnection(
        actor,
        ws,
        {
          name: 'Half pasted',
          prefix: 'half',
          url: pasted.url,
          auth: { kind: 'oauth_authorization_code', clientSecret: 'lonely' },
        },
        deps(),
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
    const bearer = await createMcpConnection(
      actor,
      ws,
      { name: 'Bearer', prefix: 'bearer', url: pasted.url, auth: { kind: 'none' } },
      deps(),
    );
    await expect(
      beginMcpSignIn(
        actor,
        ws,
        bearer.id,
        { redirectUri: REDIRECT, sessionId: SESSION, orgSlug: 'nqg' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });
});
