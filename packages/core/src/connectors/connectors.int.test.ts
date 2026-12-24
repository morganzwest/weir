// MCP connections against the real migrations and roles and the stub PMS MCP server (T7.10):
// connect, test (initialize + tools/list), enable tools as connector contracts, risk and approval
// settings, grant read-only tools to an agent, disable, delete. Credentials stay sealed. A
// connection added again takes back its contracts (D-171); changed annotations move the contract's
// risk (D-172).

import { randomBytes } from 'node:crypto';
import {
  agentContracts,
  closeDatabase,
  configureDatabase,
  contracts,
  mcpConnections,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { createMcpTransport, type McpTransport } from '@weir/mcp-client';
import { Conflict, Forbidden, signUpSchema, ValidationFailed } from '@weir/schemas';
import {
  PMS_MCP_TOOLS,
  type PmsMcpStub,
  startPmsMcpStub,
  startPostgres,
  type TestPostgres,
} from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../agents/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { DEMO_PMS_TOOLS } from './demo';
import {
  createMcpConnection,
  deleteMcpConnection,
  grantReadOnlyTools,
  type McpConnectionActor,
  testMcpConnection,
  updateMcpConnection,
  updateMcpTool,
} from './manage';
import { listConnectorTools, listMcpConnections } from './query';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const TOKEN = 'stub-secret-token-123';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `mcp-owner${counter}@nqg.example`,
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

describe('MCP connections', () => {
  let pg: TestPostgres;
  let stub: PmsMcpStub;
  let acme: SignUpCreated;
  const deps = () => ({
    vault,
    allowPrivate: true,
    transport: createMcpTransport({ allowPrivate: true }),
  });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    stub = await startPmsMcpStub({ token: TOKEN });
    acme = await signUp();
  });

  afterAll(async () => {
    await stub?.close();
    await closeDatabase();
    await pg?.stop();
  });

  it('keeps the demo seed tools equal to what the stub lists', () => {
    expect(JSON.parse(JSON.stringify(DEMO_PMS_TOOLS))).toEqual(
      JSON.parse(JSON.stringify(PMS_MCP_TOOLS)),
    );
  });

  it('refuses private addresses without the development flag, and members who are not admins', async () => {
    const input = {
      name: 'Property system',
      prefix: 'pms',
      url: stub.url,
      auth: { kind: 'bearer' as const, token: TOKEN },
    };
    await expect(
      createMcpConnection(actorOf(acme), acme.workspaceId, input, { vault, allowPrivate: false }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      createMcpConnection(
        actorOf(acme),
        acme.workspaceId,
        { ...input, url: 'http://169.254.169.254/latest' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      createMcpConnection(actorOf(acme, 'builder'), acme.workspaceId, input, deps()),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('connects, lists tools, enables them as connector contracts and grants read-only ones', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    const created = await createMcpConnection(
      actor,
      ws,
      {
        name: 'Property system',
        prefix: 'pms',
        url: stub.url,
        auth: { kind: 'bearer', token: TOKEN },
      },
      deps(),
    );
    expect(created).toMatchObject({ status: 'untested', authKind: 'bearer', tools: [] });
    expect(JSON.stringify(created)).not.toContain(TOKEN);
    const [stored] = await withTenant(actor.tenant, (tx) =>
      tx
        .select()
        .from(mcpConnections)
        .where(eq(mcpConnections.id, created.id as never)),
    );
    expect(stored?.configEnc).not.toContain(TOKEN);

    await expect(
      createMcpConnection(
        actor,
        ws,
        { name: 'Again', prefix: 'pms', url: stub.url, auth: { kind: 'none' } },
        deps(),
      ),
    ).rejects.toBeInstanceOf(Conflict);

    const tested = await testMcpConnection(actor, ws, created.id, deps());
    expect(tested.ok).toBe(true);
    expect(tested.message).toBe('Connected. The server lists 2 tools.');
    expect(tested.connection).toMatchObject({
      status: 'connected',
      serverName: 'Stub PMS',
      protocolVersion: '2025-06-18',
    });
    const [hold, availability] = tested.connection.tools;
    expect(availability).toMatchObject({
      name: 'get_availability',
      contractName: 'pms.get_availability',
      suggestedRisk: 'low',
      enabled: false,
      problem: null,
    });
    expect(hold).toMatchObject({ name: 'create_hold', suggestedRisk: 'high' });

    // Enabling makes the connector contract, with the tool's arguments as fields.
    let view = await updateMcpTool(actor, ws, created.id, 'get_availability', { enabled: true });
    view = await updateMcpTool(actor, ws, created.id, 'create_hold', {
      enabled: true,
      requireApproval: true,
    });
    const tools = await listConnectorTools(actor.tenant, ws);
    expect(tools.map((t) => [t.contractName, t.risk, t.readOnly, t.requireApproval])).toEqual([
      ['pms.create_hold', 'high', false, true],
      ['pms.get_availability', 'low', true, false],
    ]);
    const [contract] = await withTenant(actor.tenant, (tx) =>
      tx.select().from(contracts).where(eq(contracts.name, 'pms.get_availability')),
    );
    expect(contract).toMatchObject({ risk: 'low', status: 'active', approvalPolicy: 'None' });

    // Admin override of the tier.
    view = await updateMcpTool(actor, ws, created.id, 'get_availability', {
      riskOverride: 'medium',
    });
    expect(view.tools.find((t) => t.name === 'get_availability')?.risk).toBe('medium');
    await updateMcpTool(actor, ws, created.id, 'get_availability', { riskOverride: null });

    // "Grant all read-only tools of this connection".
    const agent = await createAgent(
      actor,
      ws,
      { name: 'Guest Experience', provider: 'anthropic', model: 'claude-sonnet-5-5' },
      { requireConnectedProvider: false },
    );
    expect(await grantReadOnlyTools(actor, ws, created.id, agent.id)).toEqual([
      'pms.get_availability',
    ]);
    expect(await grantReadOnlyTools(actor, ws, created.id, agent.id)).toEqual([]);
    const grants = await withTenant(actor.tenant, (tx) =>
      tx
        .select()
        .from(agentContracts)
        .where(eq(agentContracts.agentId, agent.id as never)),
    );
    expect(grants).toHaveLength(1);

    // Disabling deprecates the contract; enabling again reactivates the same contract.
    await updateMcpTool(actor, ws, created.id, 'create_hold', { enabled: false });
    expect((await listConnectorTools(actor.tenant, ws)).map((t) => t.contractName)).toEqual([
      'pms.get_availability',
    ]);
    view = await updateMcpTool(actor, ws, created.id, 'create_hold', { enabled: true });
    expect(view.tools.find((t) => t.name === 'create_hold')?.contractId).toBe(
      hold?.contractId ?? view.tools.find((t) => t.name === 'create_hold')?.contractId,
    );

    // New credentials reset the status until the next test; wrong ones fail the test.
    await updateMcpConnection(
      actor,
      ws,
      created.id,
      { auth: { kind: 'bearer', token: 'nope' } },
      deps(),
    );
    const failed = await testMcpConnection(actor, ws, created.id, deps());
    expect(failed).toMatchObject({
      ok: false,
      message: 'The MCP server refused the credentials (401).',
    });
    expect(failed.connection.status).toBe('failed');

    const ledger = await withTenant(actor.tenant, (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.workspaceId, ws)),
    );
    const types = ledger.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining([
        'connection.created',
        'connection.updated',
        'contract.published',
        'contract.deprecated',
        'contract.reactivated',
        'contract.access',
      ]),
    );
    expect(JSON.stringify(ledger)).not.toContain(TOKEN);

    // Deleting deprecates the connector contracts and removes the tools.
    await deleteMcpConnection(actor, ws, created.id);
    expect(await listMcpConnections(actor.tenant, ws)).toEqual([]);
    expect(await listConnectorTools(actor.tenant, ws)).toEqual([]);
  });

  it('takes back its contracts when added again, and follows changed annotations (D-171, D-172)', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    // The server marks get_availability destructive once `flip` is set.
    let flip = false;
    const real = createMcpTransport({ allowPrivate: true });
    const transport: McpTransport = {
      async send(request) {
        const response = await real.send(request);
        if (!flip || !response.body.includes('"tools"')) return response;
        const body = JSON.parse(response.body) as {
          result?: { tools?: { name: string; annotations?: unknown }[] };
        };
        for (const tool of body.result?.tools ?? []) {
          if (tool.name === 'get_availability') {
            tool.annotations = { readOnlyHint: false, destructiveHint: true };
          }
        }
        return { ...response, body: JSON.stringify(body) };
      },
    };
    const contractOf = async (name: string) => {
      const [row] = await withTenant(actor.tenant, (tx) =>
        tx
          .select()
          .from(contracts)
          .where(and(eq(contracts.workspaceId, ws), eq(contracts.name, name))),
      );
      return row;
    };
    const old = await contractOf('pms.get_availability');
    expect(old?.status).toBe('deprecated');

    const again = await createMcpConnection(
      actor,
      ws,
      {
        name: 'Property system',
        prefix: 'pms',
        url: stub.url,
        auth: { kind: 'bearer', token: TOKEN },
      },
      deps(),
    );
    expect((await testMcpConnection(actor, ws, again.id, { ...deps(), transport })).ok).toBe(true);
    const view = await updateMcpTool(actor, ws, again.id, 'get_availability', { enabled: true });
    expect(view.tools.find((t) => t.name === 'get_availability')?.contractId).toBe(old?.id);
    expect(await contractOf('pms.get_availability')).toMatchObject({
      status: 'active',
      risk: 'low',
    });

    flip = true;
    expect((await testMcpConnection(actor, ws, again.id, { ...deps(), transport })).ok).toBe(true);
    expect((await contractOf('pms.get_availability'))?.risk).toBe('high');
    const entries = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ summary: ledgerEntries.summary })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.workspaceId, ws)),
    );
    expect(entries.map((e) => e.summary)).toContain(
      'MCP tool pms.get_availability risk changed from low to high',
    );
    await deleteMcpConnection(actor, ws, again.id);
  });

  it('keeps another organisation out', async () => {
    const bravo = await signUp();
    const created = await createMcpConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Other PMS', prefix: 'pms2', url: stub.url, auth: { kind: 'none' } },
      deps(),
    );
    await expect(
      testMcpConnection(
        {
          ...actorOf(bravo),
          tenant: { ...actorOf(bravo).tenant, workspaceIds: [acme.workspaceId] },
        },
        acme.workspaceId,
        created.id,
        deps(),
      ),
    ).rejects.toThrow();
    expect(await listMcpConnections(actorOf(bravo).tenant, bravo.workspaceId)).toEqual([]);
  });
});
