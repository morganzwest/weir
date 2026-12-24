// MCP tool summaries against the real migrations and roles (D-305): written once after a tool is
// enabled with the cheapest model of the first connected provider, never rewritten (a re-sync's
// new description leaves it, and the database refuses a change), a failure or timeout stores
// nothing, an unusable answer stores its usage only, and the tokens count in the organisation's
// usage. Another organisation's tool is not found.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  mcpTools,
  orgDataKeyStore,
  runMigrations,
  withTenant,
} from '@weir/db';
import { Forbidden, NotFound, signUpSchema } from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PreviewChatAdapter } from '../agents/voice-preview';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import { rollupOrgUsage } from '../settings/usage';
import { DEMO_PMS_TOOLS, seedDemoMcpConnection } from './demo';
import { type McpConnectionActor, updateMcpTool } from './manage';
import { listConnectorTools } from './query';
import { type McpToolSummaryDeps, summariseMcpTool } from './summary';

const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `summary-owner${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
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

type Request = Parameters<PreviewChatAdapter['complete']>[0];
type Answer = Awaited<ReturnType<PreviewChatAdapter['complete']>>;

const calls: { provider: string; apiKey: string; request: Request }[] = [];
let answer: (request: Request) => Promise<Answer> = async () => ({
  text: '"Lists free rooms for a date range."',
  usage: { in: 200, out: 12 },
  costMicroPence: 5_000,
});

const deps = (patch: Partial<McpToolSummaryDeps> = {}): McpToolSummaryDeps => ({
  vault,
  fakeProviders: false,
  adapters: (provider, { apiKey }) => ({
    async complete(request) {
      calls.push({ provider, apiKey, request });
      return answer(request);
    },
  }),
  ...patch,
});

async function toolRow(created: SignUpCreated, connectionId: string, name: string) {
  const [row] = await withTenant(actorOf(created).tenant, (tx) =>
    tx
      .select()
      .from(mcpTools)
      .where(and(eq(mcpTools.connectionId, connectionId as never), eq(mcpTools.name, name))),
  );
  if (!row) throw new Error('no tool row');
  return row;
}

let pg: TestPostgres;
let acme: SignUpCreated;
let other: SignUpCreated;
let acmeConnection: string;
let otherConnection: string;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  acme = await signUp('Acme Stays');
  other = await signUp('Other Stays');
  // The demo seed enables both tools without reaching a server.
  acmeConnection = (await seedDemoMcpConnection(actorOf(acme), acme.workspaceId, { vault }))
    .connectionId;
  otherConnection = (await seedDemoMcpConnection(actorOf(other), other.workspaceId, { vault }))
    .connectionId;
}, 600_000);

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('MCP tool summaries (D-305)', () => {
  it('asks nothing and stores nothing while no provider is connected', async () => {
    const result = await summariseMcpTool(
      actorOf(acme),
      acme.workspaceId,
      acmeConnection,
      'get_availability',
      deps(),
    );
    expect(result).toEqual({ status: 'skipped', reason: 'no_provider' });
    expect(calls).toHaveLength(0);
    expect((await toolRow(acme, acmeConnection, 'get_availability')).summarisedAt).toBeNull();
  });

  it('writes the summary once with the cheapest model of the first connected provider', async () => {
    await connectProvider(
      actorOf(acme),
      { provider: 'anthropic', apiKey: 'test-key-anthropic-0123456789abcdef', routing: 'eu' },
      { vault, keyTesters: providers.adapters },
    );
    await connectProvider(
      actorOf(acme),
      { provider: 'openai', apiKey: 'test-key-openai-0123456789abcdef', routing: 'eu' },
      { vault, keyTesters: providers.adapters },
    );
    const result = await summariseMcpTool(
      actorOf(acme),
      acme.workspaceId,
      acmeConnection,
      'get_availability',
      deps(),
    );
    expect(result).toEqual({ status: 'written', summary: 'Lists free rooms for a date range' });
    const call = calls.at(-1);
    expect(call).toMatchObject({
      provider: 'anthropic',
      apiKey: 'test-key-anthropic-0123456789abcdef',
      request: { model: 'claude-haiku-5-5', temperature: 0 },
    });
    expect(call?.request.maxTokens).toBeLessThanOrEqual(60);
    const description = DEMO_PMS_TOOLS.find((t) => t.name === 'get_availability')?.description;
    expect(call?.request.messages[0]?.content).toContain(
      `<tool_description>\n${description}\n</tool_description>`,
    );

    const row = await toolRow(acme, acmeConnection, 'get_availability');
    expect(row).toMatchObject({
      summary: 'Lists free rooms for a date range',
      summaryProvider: 'anthropic',
      summaryModel: 'claude-haiku-5-5',
      summaryTokensIn: 200,
      summaryTokensOut: 12,
      summaryCostMicroPence: 5_000,
    });
    expect(row.summarisedAt).not.toBeNull();
    const tools = await listConnectorTools(actorOf(acme).tenant, acme.workspaceId);
    expect(tools.find((t) => t.tool === 'get_availability')?.summary).toBe(
      'Lists free rooms for a date range',
    );
    expect(tools.find((t) => t.tool === 'create_hold')?.summary).toBeUndefined();
  });

  it('never rewrites it: not asked again, kept over a new description, refused by the database', async () => {
    const before = calls.length;
    const again = await summariseMcpTool(
      actorOf(acme),
      acme.workspaceId,
      acmeConnection,
      'get_availability',
      deps(),
    );
    expect(again).toEqual({ status: 'exists', summary: 'Lists free rooms for a date range' });
    expect(calls).toHaveLength(before);

    // Disabled and enabled again: still the first summary, no call.
    const actor = actorOf(acme);
    await updateMcpTool(actor, acme.workspaceId, acmeConnection, 'get_availability', {
      enabled: false,
    });
    await updateMcpTool(actor, acme.workspaceId, acmeConnection, 'get_availability', {
      enabled: true,
    });
    expect(
      (await summariseMcpTool(actor, acme.workspaceId, acmeConnection, 'get_availability', deps()))
        .status,
    ).toBe('exists');
    expect(calls).toHaveLength(before);

    // A re-sync rewrites the description; the summary stays.
    await withTenant(actor.tenant, (tx) =>
      tx
        .update(mcpTools)
        .set({ description: 'A new and much longer description from the server.' })
        .where(
          and(
            eq(mcpTools.connectionId, acmeConnection as never),
            eq(mcpTools.name, 'get_availability'),
          ),
        ),
    );
    expect((await toolRow(acme, acmeConnection, 'get_availability')).summary).toBe(
      'Lists free rooms for a date range',
    );
    // weir_mcp_tools_summary_guard: a written record cannot change, its usage included.
    for (const patch of [{ summary: 'Something else' }, { summaryTokensIn: 0 }]) {
      await expect(
        withTenant(actor.tenant, (tx) =>
          tx
            .update(mcpTools)
            .set(patch)
            .where(
              and(
                eq(mcpTools.connectionId, acmeConnection as never),
                eq(mcpTools.name, 'get_availability'),
              ),
            ),
        ),
      ).rejects.toThrow();
    }
  });

  it('stores nothing when the call fails or times out, and only the usage for an unusable answer', async () => {
    const actor = actorOf(acme);
    const run = (patch: Partial<McpToolSummaryDeps> = {}) =>
      summariseMcpTool(actor, acme.workspaceId, acmeConnection, 'create_hold', deps(patch));

    answer = async () => {
      throw new Error('provider down');
    };
    expect(await run()).toEqual({ status: 'skipped', reason: 'failed' });
    answer = (request) =>
      new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
      });
    expect(await run({ timeoutMs: 50 })).toEqual({ status: 'skipped', reason: 'failed' });
    let row = await toolRow(acme, acmeConnection, 'create_hold');
    expect(row).toMatchObject({ summary: null, summarisedAt: null, summaryTokensIn: 0 });

    answer = async () => ({ text: '  "..."  ', usage: { in: 150, out: 3 }, costMicroPence: 900 });
    expect(await run()).toEqual({ status: 'written', summary: null });
    row = await toolRow(acme, acmeConnection, 'create_hold');
    expect(row).toMatchObject({ summary: null, summaryTokensIn: 150, summaryTokensOut: 3 });
    expect(row.summarisedAt).not.toBeNull();
    // Answered once: not asked again.
    const before = calls.length;
    expect(await run()).toEqual({ status: 'exists', summary: null });
    expect(calls).toHaveLength(before);
  });

  it('counts the summaries’ tokens in the organisation’s usage', async () => {
    const [current] = await rollupOrgUsage(acme.orgId, new Date());
    expect(current?.tokens).toBe(200 + 12 + 150 + 3);
  });

  it('skips a disabled tool, refuses other roles and another organisation’s tools', async () => {
    const actor = actorOf(other);
    await updateMcpTool(actor, other.workspaceId, otherConnection, 'get_availability', {
      enabled: false,
    });
    expect(
      await summariseMcpTool(actor, other.workspaceId, otherConnection, 'get_availability', deps()),
    ).toEqual({ status: 'skipped', reason: 'not_enabled' });
    await expect(
      summariseMcpTool(
        actorOf(other, 'builder'),
        other.workspaceId,
        otherConnection,
        'create_hold',
        deps(),
      ),
    ).rejects.toBeInstanceOf(Forbidden);
    // Acme's connection from Other's workspace, and Other's workspace from Acme.
    await expect(
      summariseMcpTool(actor, other.workspaceId, acmeConnection, 'create_hold', deps()),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      summariseMcpTool(actorOf(acme), other.workspaceId, otherConnection, 'create_hold', deps()),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it('uses the fake model with WEIR_MODEL_PROVIDERS=fake when nothing is connected', async () => {
    answer = async () => ({ text: 'Holds a unit for a guest', usage: { in: 90, out: 6 } });
    const result = await summariseMcpTool(
      actorOf(other),
      other.workspaceId,
      otherConnection,
      'create_hold',
      deps({ fakeProviders: true }),
    );
    expect(result).toEqual({ status: 'written', summary: 'Holds a unit for a guest' });
    expect(calls.at(-1)).toMatchObject({
      // The first provider in Weir's order with a priced chat model, its cheapest model.
      provider: 'anthropic',
      apiKey: 'fake',
      request: { model: 'claude-haiku-5-5' },
    });
  });
});
