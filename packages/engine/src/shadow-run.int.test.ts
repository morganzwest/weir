// Shadow runs end to end (D-320) against the real infra/postgres image: a handled HubSpot thread
// stored on a shadow run is replayed by the `agent.shadow_run` worker against the sample Guest
// Experience agent with a scripted model. Each reply sees only the thread up to its guest message;
// contract calls are captured, never published; the judge gives a verdict and a why; the cost
// counts toward the agent's budget; the ledger entry carries counts only, never message text.

import {
  type AgentActor,
  type ContractActor,
  seedSampleAgents,
  seedSampleContracts,
  signUpOwner,
} from '@weir/core';
import {
  type AgentId,
  agentSpendToday,
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  shadowRuns,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { type CompletionRequest, priceBookFrom } from '@weir/providers';
import {
  readShadowResults,
  SHADOW_JUDGE_RUBRIC,
  type ShadowRunJob,
  signUpSchema,
} from '@weir/schemas';
import {
  createFakeClock,
  jsonReply,
  scriptedProviders,
  startPostgres,
  type TestPostgres,
  textReply,
  toolCallReply,
} from '@weir/testing';
import { desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runShadowRun, type ShadowRunDeps } from './agent';
import type { ProviderKeyResolver } from './provider-keys';

const { events, ledgerEntries } = schema;
const clock = createFakeClock('2026-12-13T10:00:00.000Z');
const signal = new AbortController().signal;
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

interface World {
  tenant: TenantCtx;
  ws: string;
  orgId: string;
  agentId: AgentId;
}

let counter = 0;
async function world(): Promise<World> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@shadow-runs.example`,
      password: 'correct horse battery staple',
      organisationName: `Arvel ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  };
  const actor = { tenant, role: 'owner' } as AgentActor & ContractActor;
  const contracts = await seedSampleContracts(actor, created.workspaceId, 'arvel');
  const seeded = await seedSampleAgents(actor, created.workspaceId, 'arvel', contracts);
  const guest = seeded.find((a) => a.key === 'guest');
  if (!guest) throw new Error('Guest Experience was not seeded');
  return {
    tenant,
    ws: created.workspaceId,
    orgId: created.orgId,
    agentId: guest.agentId as AgentId,
  };
}

const keys: ProviderKeyResolver = {
  resolve: async (_orgId, provider) => ({
    provider,
    apiKey: `test-key-${provider}`,
    routing: 'eu',
    endpoint: null,
  }),
};

const prices = priceBookFrom([
  {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    kind: 'chat',
    inPer1kGbp: '0.012',
    outPer1kGbp: '0.008',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
  },
]);

function deps(providers: ReturnType<typeof scriptedProviders>): ShadowRunDeps {
  return {
    keys,
    adapters: (provider) => providers.adapters[provider],
    fakeProviders: false,
    prices: async () => prices,
    clock,
  };
}

const THREAD = [
  {
    from: 'guest',
    text: 'The wifi in flat 4B is down.',
    at: '2026-12-12T23:28:00.000Z',
    author: null,
  },
  {
    from: 'team',
    text: 'Sorry Sofie, please restart the router by the door.',
    at: '2026-12-13T00:40:00.000Z',
    author: 'Priya Shah',
  },
  {
    from: 'guest',
    text: 'Still down. Can I check in early tomorrow at 11:00 instead?',
    at: '2026-12-13T07:10:00.000Z',
    author: null,
  },
  {
    from: 'team',
    text: 'I have asked the team about 11:00 for you.',
    at: '2026-12-13T08:02:00.000Z',
    author: 'Priya Shah',
  },
];

async function queueShadow(
  w: World,
  draftSnapshot: Record<string, unknown> | null = null,
): Promise<ShadowRunJob> {
  const id = newId('shr');
  await withTenant(w.tenant, (tx) =>
    tx.insert(shadowRuns).values({
      id,
      draftSnapshot,
      orgId: w.orgId as never,
      workspaceId: w.ws as never,
      agentId: w.agentId,
      ticketId: '20000000013',
      threadId: '9921044',
      portalId: '10000001',
      title: 'Wifi down in flat 4B',
      guestName: 'Sofie L.',
      handledBy: 'Priya Shah',
      thread: THREAD,
      total: 2,
    }),
  );
  return { orgId: w.orgId, workspaceId: w.ws, agentId: w.agentId, shadowRunId: id };
}

const attempt = { lastAttempt: false, signal };

describe('shadow runs (D-320)', () => {
  it('replays each guest message fairly, judges it, captures calls and sends nothing', async () => {
    const w = await world();
    const job = await queueShadow(w);
    const requests: CompletionRequest[] = [];
    const seen = (reply: ReturnType<typeof textReply>) => (request: CompletionRequest) => {
      requests.push(request);
      return reply;
    };
    const providers = scriptedProviders(
      [
        seen(textReply('Sorry about the wifi. Please restart the router by the door.')),
        seen(jsonReply({ verdict: 'same', why: 'Both suggest restarting the router.' })),
        seen(
          toolCallReply(
            'guest.checkin.early_request',
            {
              reservationId: 'AA-24811',
              guestName: 'Sofie L.',
              requestedTime: '11:00',
              reason: 'Wifi down',
              conversationId: 'hubspot-10000001-9921044',
            },
            { text: 'I have asked the team about 11:00.' },
          ),
        ),
        seen(jsonReply({ verdict: 'better', why: 'It also raised the request at once.' })),
      ],
      { prices },
    );

    expect(await runShadowRun(job, deps(providers), attempt)).toEqual({
      kind: 'completed',
      done: 2,
      errored: 0,
    });

    // Fairness: the first reply never sees the second guest message or the team's answers after it.
    const first = JSON.stringify(requests[0]?.messages);
    expect(first).toContain('wifi in flat 4B');
    expect(first).not.toContain('Still down');
    expect(first).not.toContain('restart the router');
    // The second reply sees the first exchange, the team's reply included.
    expect(JSON.stringify(requests[2]?.messages)).toContain('restart the router');
    // The judge uses the fixed rubric at temperature 0 with a schema.
    expect(requests[1]?.system).toBe(SHADOW_JUDGE_RUBRIC);
    expect(requests[1]?.temperature).toBe(0);
    expect(requests[1]?.responseSchema).toBeDefined();

    const [run] = await withTenant(w.tenant, (tx) =>
      tx
        .select()
        .from(shadowRuns)
        .where(eq(shadowRuns.id, job.shadowRunId as never)),
    );
    expect(run).toMatchObject({ status: 'completed', same: 1, better: 1, worse: 0, handoff: 0 });
    const results = readShadowResults(run?.results);
    expect(results.map((r) => [r.index, r.status, r.verdict])).toEqual([
      [0, 'done', 'same'],
      [1, 'done', 'better'],
    ]);
    expect(results[0]?.why).toBe('Both suggest restarting the router.');
    expect(results[1]?.call).toEqual({ contract: 'guest.checkin.early_request', ran: false });
    expect(run?.costMicroPence).toBeGreaterThan(0);

    // Nothing left Weir: no event published.
    const published = await withTenant(w.tenant, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.workspaceId, w.ws as never)),
    );
    expect(published).toEqual([]);

    // The ledger holds counts only.
    const ledger = await withTenant(w.tenant, (tx) =>
      tx
        .select({ type: ledgerEntries.type, payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'agent.shadow_ran')),
    );
    expect(ledger).toHaveLength(1);
    const payload = JSON.stringify(ledger[0]?.payload);
    expect(payload).toContain(job.shadowRunId);
    expect(payload).not.toMatch(/wifi|router|Sofie|Priya/i);

    // The cost counts toward the agent's spend today.
    const spend = await withTenant(w.tenant, (tx) =>
      agentSpendToday(tx, {
        orgId: w.orgId as never,
        workspaceId: w.ws as never,
        agentIds: [w.agentId],
        now: clock.now(),
      }),
    );
    expect(spend.get(w.agentId)?.spentMicroPence).toBeGreaterThanOrEqual(
      Number(run?.costMicroPence ?? 0),
    );

    // A settled run is not replayed again.
    expect(await runShadowRun(job, deps(providers), attempt)).toEqual({
      kind: 'already_settled',
    });
  });

  it('D-322: a draft run replays the frozen draft, not the live agent', async () => {
    const w = await world();
    const [live] = await withTenant(w.tenant, (tx) =>
      tx
        .select({ snapshot: schema.agentVersions.snapshot })
        .from(schema.agentVersions)
        .where(eq(schema.agentVersions.agentId, w.agentId))
        .orderBy(desc(schema.agentVersions.version))
        .limit(1),
    );
    const draft = {
      ...(live?.snapshot as Record<string, unknown>),
      systemPrompt: 'DRAFT PROMPT: answer in one line.',
    };
    const job = await queueShadow(w, draft);
    const requests: CompletionRequest[] = [];
    const seen = (reply: ReturnType<typeof textReply>) => (request: CompletionRequest) => {
      requests.push(request);
      return reply;
    };
    const providers = scriptedProviders(
      [
        seen(textReply('Please restart the router.')),
        seen(jsonReply({ verdict: 'same', why: 'Same advice.' })),
        seen(textReply('The team will confirm 11:00.')),
        seen(jsonReply({ verdict: 'same', why: 'Same answer.' })),
      ],
      { prices },
    );
    expect(await runShadowRun(job, deps(providers), attempt)).toMatchObject({
      kind: 'completed',
    });
    expect(requests[0]?.system).toContain('DRAFT PROMPT');
    const ledger = await withTenant(w.tenant, (tx) =>
      tx
        .select({ payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'agent.shadow_ran')),
    );
    expect(ledger.map((l) => (l.payload as { draft?: boolean }).draft)).toContain(true);
  });
});
