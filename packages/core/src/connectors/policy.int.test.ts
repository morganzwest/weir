// MCP tool policies against the real migrations and roles and the stub PMS MCP server (D-223 to
// D-227): who may save them, what is checked, locks leaving the contract (and its next version),
// the ledger entry (before and after, lock values as digests), the workspace redaction key, and
// the preview on a pasted sample or a live call of a read-only tool, which saves nothing.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  contracts,
  contractVersions,
  mcpTools,
  redactionKeys,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { createMcpTransport } from '@weir/mcp-client';
import {
  blankFlowDraft,
  Conflict,
  type FlowDraft,
  Forbidden,
  MCP_TOOL_POLICY_COPY,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { type PmsMcpStub, startPmsMcpStub, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContract } from '../contracts/manage';
import { validateFlowDraft } from '../flows/validate';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  createMcpConnection,
  type McpConnectionActor,
  testMcpConnection,
  updateMcpTool,
} from './manage';
import {
  MCP_TOOL_POLICY_SERVICE_COPY,
  previewMcpToolRedaction,
  updateMcpToolPolicy,
} from './policy';
import { listConnectorTools } from './query';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const TOKEN = 'policy-secret-token-123';

const actorOf = (created: SignUpCreated, role = 'owner'): McpConnectionActor => ({
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  },
  role,
});

describe('MCP tool policies', () => {
  let pg: TestPostgres;
  let stub: PmsMcpStub;
  let acme: SignUpCreated;
  let connectionId: string;
  const deps = () => ({
    vault,
    allowPrivate: true,
    transport: createMcpTransport({ allowPrivate: true }),
  });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    stub = await startPmsMcpStub({ token: TOKEN });
    const created = await signUpOwner(
      signUpSchema.parse({
        name: 'Morgan West',
        email: 'policy-owner@nqg.example',
        password: 'correct horse battery staple',
        organisationName: 'Northquay Group',
        terms: true,
      }),
      { hashPassword: async (p: string) => `test-hash:${p.length}` },
    );
    if (created.kind !== 'created') throw new Error('sign-up failed');
    acme = created;
    const actor = actorOf(acme);
    const connection = await createMcpConnection(
      actor,
      acme.workspaceId,
      {
        name: 'Property system',
        prefix: 'pms',
        url: stub.url,
        auth: { kind: 'bearer', token: TOKEN },
      },
      deps(),
    );
    connectionId = connection.id;
    expect((await testMcpConnection(actor, acme.workspaceId, connectionId, deps())).ok).toBe(true);
  });

  afterAll(async () => {
    await stub?.close();
    await closeDatabase();
    await pg?.stop();
  });

  const ledger = (type: string) =>
    withTenant(actorOf(acme).tenant, (tx) =>
      tx
        .select({ payload: ledgerEntries.payload, summary: ledgerEntries.summary })
        .from(ledgerEntries)
        .where(and(eq(ledgerEntries.workspaceId, acme.workspaceId), eq(ledgerEntries.type, type)))
        .orderBy(desc(ledgerEntries.seq)),
    );

  it('needs an enabled tool and an owner or admin', async () => {
    const ws = acme.workspaceId;
    await expect(
      updateMcpToolPolicy(actorOf(acme), ws, connectionId, 'get_availability', {}, deps()),
    ).rejects.toBeInstanceOf(Conflict);
    await updateMcpTool(actorOf(acme), ws, connectionId, 'get_availability', { enabled: true });
    await updateMcpTool(actorOf(acme), ws, connectionId, 'create_hold', { enabled: true });
    await expect(
      updateMcpToolPolicy(
        actorOf(acme, 'builder'),
        ws,
        connectionId,
        'get_availability',
        {},
        deps(),
      ),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      previewMcpToolRedaction(
        actorOf(acme, 'viewer'),
        ws,
        connectionId,
        'get_availability',
        { redaction: {}, sample: '{}' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('checks locks against the arguments, and caching against read-only', async () => {
    const save = (tool: string, input: Parameters<typeof updateMcpToolPolicy>[4]) =>
      updateMcpToolPolicy(actorOf(acme), acme.workspaceId, connectionId, tool, input, deps());
    const issue = async (promise: Promise<unknown>) => {
      const error = await promise.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationFailed);
      return (error as ValidationFailed).message;
    };
    expect(await issue(save('get_availability', { locks: { hotel: 'x' } }))).toBe(
      MCP_TOOL_POLICY_COPY.lockUnknown('hotel'),
    );
    expect(await issue(save('get_availability', { locks: { guests: 'two' } }))).toMatch(
      /guests must be/,
    );
    expect(await issue(save('get_availability', { locks: { building: 'Mayfair' } }))).toBe(
      MCP_TOOL_POLICY_COPY.lockChoice('building'),
    );
    expect(
      await issue(
        save('get_availability', {
          locks: { from: '2026-12-10', to: '2026-12-12', guests: 2, building: 'Hoxton' },
        }),
      ),
    ).toBe(MCP_TOOL_POLICY_COPY.lockAll);
    expect(await issue(save('create_hold', { cacheSeconds: 60 }))).toBe(
      MCP_TOOL_POLICY_COPY.cacheReadOnly,
    );
    // Every rule within its limits, the whole over the column's 64 KB.
    const path = ['a', 'b', 'c'].map((c) => c.repeat(99)).join('.');
    expect(
      await issue(
        save('get_availability', {
          redaction: {
            allow: { paths: Array.from({ length: 100 }, () => path) },
            fields: Array.from({ length: 100 }, () => ({ path, action: 'remove' as const })),
            patterns: Array.from({ length: 10 }, (_, i) => ({
              kind: 'custom' as const,
              name: `Pattern ${i}`,
              regex: 'x'.repeat(200),
              action: 'replace' as const,
            })),
          },
        }),
      ),
    ).toBe(MCP_TOOL_POLICY_SERVICE_COPY.tooLarge);
  });

  it('saves a policy: locks leave the contract, which gets its next version, and the ledger keeps no values', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    const versionOf = async () => {
      const [row] = await withTenant(actor.tenant, (tx) =>
        tx
          .select({ version: contracts.currentVersion, id: contracts.id })
          .from(contracts)
          .where(eq(contracts.name, 'pms.get_availability')),
      );
      return row;
    };
    const before = await versionOf();
    const view = await updateMcpToolPolicy(
      actor,
      ws,
      connectionId,
      'get_availability',
      {
        locks: { building: 'Hoxton' },
        cacheSeconds: 300,
        limits: { perMinute: 30 },
        redaction: {
          fields: [{ path: 'units[*].ratePence', action: 'remove', audience: 'agent' }],
        },
      },
      deps(),
    );
    const tool = view.tools.find((t) => t.name === 'get_availability');
    expect(tool?.policy).toMatchObject({
      locks: { building: 'Hoxton' },
      cacheSeconds: 300,
      limits: { perMinute: 30 },
    });
    expect(tool?.policyUnreadable).toBe(false);
    const after = await versionOf();
    expect(after?.version).toBe((before?.version ?? 0) + 1);
    const [version] = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ fields: contractVersions.fields })
        .from(contractVersions)
        .where(
          and(
            eq(contractVersions.contractId, after?.id as never),
            eq(contractVersions.version, after?.version ?? 0),
          ),
        ),
    );
    expect(((version?.fields ?? []) as { name: string }[]).map((f) => f.name).sort()).toEqual([
      'from',
      'guests',
      'to',
    ]);
    const summary = (await listConnectorTools(actor.tenant, ws)).find(
      (t) => t.tool === 'get_availability',
    );
    expect(summary?.lockedArguments).toEqual(['building']);
    expect(Object.keys(summary?.inputSchema.properties as object).sort()).toEqual([
      'from',
      'guests',
      'to',
    ]);

    const [entry] = await ledger('connection.updated');
    expect(entry?.summary).toBe('MCP tool pms.get_availability policies updated');
    const payload = entry?.payload as {
      policy: { before: unknown; after: { locks: Record<string, string>; cacheSeconds: number } };
      contractVersion: number;
    };
    expect(payload.policy.before).toMatchObject({ locks: {}, cacheSeconds: null });
    expect(payload.policy.after.cacheSeconds).toBe(300);
    expect(payload.policy.after.locks.building).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(entry)).not.toContain('Hoxton');
    expect(payload.contractVersion).toBe(after?.version);

    // Saving the same locks again publishes no new version; testing the connection keeps them out.
    await updateMcpToolPolicy(
      actor,
      ws,
      connectionId,
      'get_availability',
      { locks: { building: 'Hoxton' } },
      deps(),
    );
    await testMcpConnection(actor, ws, connectionId, deps());
    expect((await versionOf())?.version).toBe(after?.version);
  });

  it('creates the workspace redaction key, sealed, the first time a rule hashes', async () => {
    const actor = actorOf(acme);
    const keys = () =>
      withTenant(actor.tenant, (tx) =>
        tx.select({ keyEnc: redactionKeys.keyEnc }).from(redactionKeys),
      );
    expect(await keys()).toEqual([]);
    await updateMcpToolPolicy(
      actor,
      acme.workspaceId,
      connectionId,
      'get_availability',
      { redaction: { fields: [{ path: 'units[*].unit', action: 'hash' }] } },
      deps(),
    );
    const [key] = await keys();
    expect(key?.keyEnc).toMatch(/^cv\d+\./);
    // The key stays the same afterwards (hashes keep matching).
    await updateMcpToolPolicy(
      actor,
      acme.workspaceId,
      connectionId,
      'get_availability',
      { redaction: { patterns: [{ kind: 'builtin', builtin: 'email', action: 'hash' }] } },
      deps(),
    );
    expect(await keys()).toEqual([key]);
  });

  it('previews a sample: raw, for everyone and for the agent, and saves nothing', async () => {
    const actor = actorOf(acme);
    const before = (await ledger('connection.updated')).length;
    const [stored] = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ policy: mcpTools.policy })
        .from(mcpTools)
        .where(eq(mcpTools.name, 'get_availability')),
    );
    const sample = JSON.stringify({
      guest: { name: 'Amelia Hart', email: 'amelia@example.com' },
      units: [{ unit: 'Hoxton 1.02', ratePence: 13000 }],
    });
    const result = await previewMcpToolRedaction(
      actor,
      acme.workspaceId,
      connectionId,
      'get_availability',
      {
        redaction: {
          fields: [
            { path: 'guest.name', action: 'replace' },
            { path: 'units[*].ratePence', action: 'remove', audience: 'agent' },
          ],
          patterns: [{ kind: 'builtin', builtin: 'email', action: 'hash' }],
        },
        sample,
      },
      deps(),
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.preview.live).toBe(false);
    expect(result.preview.raw).toEqual(JSON.parse(sample));
    expect(result.preview.everyone).toEqual({
      guest: { name: '[redacted]', email: expect.stringMatching(/^hash_[0-9a-f]{24}$/) },
      units: [{ unit: 'Hoxton 1.02', ratePence: 13000 }],
    });
    expect(result.preview.agent).toMatchObject({ units: [{ unit: 'Hoxton 1.02' }] });
    expect(result.preview.redactions).toEqual({ everyone: 2, agent: 1 });
    expect((await ledger('connection.updated')).length).toBe(before);
    const [still] = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ policy: mcpTools.policy })
        .from(mcpTools)
        .where(eq(mcpTools.name, 'get_availability')),
    );
    expect(still).toEqual(stored);
    await expect(
      previewMcpToolRedaction(
        actor,
        acme.workspaceId,
        connectionId,
        'get_availability',
        { redaction: {}, sample: '[1, 2]' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });

  it('previews a live call of a read-only tool, with the draft locks, and refuses other tools', async () => {
    const actor = actorOf(acme);
    const result = await previewMcpToolRedaction(
      actor,
      acme.workspaceId,
      connectionId,
      'get_availability',
      {
        redaction: { fields: [{ path: 'units[*].ratePence', action: 'last', keep: 2 }] },
        locks: { building: 'Shoreditch' },
        args: '{"from": "2026-12-10", "to": "2026-12-12", "building": "Hoxton"}',
      },
      deps(),
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.preview.live).toBe(true);
    expect(stub.calls.at(-1)).toMatchObject({
      tool: 'get_availability',
      args: { from: '2026-12-10', to: '2026-12-12', building: 'Shoreditch' },
    });
    const units = result.preview.everyone.units as { building: string; ratePence: string }[];
    expect(units.every((u) => u.building === 'Shoreditch')).toBe(true);
    expect(units.map((u) => u.ratePence)).toEqual(['****00', '****00']);

    const before = stub.calls.length;
    const error = await previewMcpToolRedaction(
      actor,
      acme.workspaceId,
      connectionId,
      'create_hold',
      { redaction: {}, args: '{"unit": "Hoxton 1.02"}' },
      deps(),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationFailed);
    expect((error as Error).message).toBe(MCP_TOOL_POLICY_COPY.previewReadOnly);
    expect(stub.calls.length).toBe(before);

    // A tool error comes back as a message, not a thrown error.
    const failed = await previewMcpToolRedaction(
      actor,
      acme.workspaceId,
      connectionId,
      'get_availability',
      { redaction: {}, args: '{"from": "soon", "to": "later"}' },
      deps(),
    );
    expect(failed.ok).toBe(false);
  });

  it('lets read-only tools look things up before the approval of a high-risk trigger (D-314)', async () => {
    const actor = actorOf(acme);
    const ws = acme.workspaceId;
    await updateMcpTool(actor, ws, connectionId, 'get_availability', { enabled: true });
    await updateMcpTool(actor, ws, connectionId, 'create_hold', { enabled: true });
    const refund = await createContract(actor, ws, {
      name: 'billing.refund.lookup',
      title: 'Request a refund',
      risk: 'high',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    const blank = blankFlowDraft({ kind: 'contract', name: refund.name, contractId: refund.id });
    const tool = (id: string, name: string, contract: string, y: number) => ({
      id,
      type: 'mcp' as const,
      name,
      x: 400,
      y,
      cfg: { contract, args: {}, inputSchema: { type: 'object' } },
    });
    const draft = {
      ...blank,
      nodes: [
        ...blank.nodes,
        tool('n2', 'Check availability', 'pms.get_availability', 180),
        tool('n3', 'Hold the unit', 'pms.create_hold', 320),
      ],
      edges: [
        { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
        { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
      ],
    } as FlowDraft;
    const required = async () =>
      (await validateFlowDraft(actor, ws, draft)).errors
        .filter((i) => i.code === 'approval_required')
        .map((i) => i.nodeId);
    expect(await required()).toEqual(['n3']);

    // A read-only tool that people chose to approve each time is no longer a plain lookup.
    await updateMcpTool(actor, ws, connectionId, 'get_availability', { requireApproval: true });
    expect(await required()).toEqual(['n2', 'n3']);
    await updateMcpTool(actor, ws, connectionId, 'get_availability', { requireApproval: false });
  });
});
