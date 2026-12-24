// Agent test runs end to end (D-288 to D-290) against the real infra/postgres image: tests saved and
// queued through the core service are run by the `agent.test_run` worker against the sample Guest
// Experience agent with a scripted model. Nothing is published or sent (no events, no messages);
// contract calls are captured and checked against the contract; the judge is asked with the
// agent's own model; costs count toward the agent's budget; at the budget tests error without a
// model call; a deleted agent fails the run; the ledger holds counts only.

import {
  type AgentActor,
  type ContractActor,
  runAgentTests,
  saveAgentTest,
  seedSampleAgents,
  seedSampleContracts,
  setAgentTestSettings,
  signUpOwner,
} from '@weir/core';
import {
  type AgentId,
  agentSpendToday,
  agents,
  agentTestResults,
  agentTestRuns,
  closeDatabase,
  configureDatabase,
  conversationMessages,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { type CompletionRequest, priceBookFrom } from '@weir/providers';
import {
  AGENT_TEST_COPY,
  AGENT_TEST_JUDGE_RUBRIC,
  type AgentTestRunJob,
  QUEUE_NAMES,
  type SaveAgentTestInput,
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
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AgentTestRunDeps, runAgentTestRun } from './agent';
import type { ProviderKeyResolver } from './provider-keys';
import { FakeQueue } from './test/harness';

const { events, ledgerEntries } = schema;
const clock = createFakeClock('2026-12-08T10:00:00.000Z');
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
  actor: AgentActor;
  ws: string;
  agentId: AgentId;
  queue: FakeQueue;
}

let counter = 0;
async function world(): Promise<World> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@test-runs.example`,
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
    actor,
    ws: created.workspaceId,
    agentId: guest.agentId as AgentId,
    queue: new FakeQueue(clock),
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

// The agent's claude-sonnet-5-5 has no price: the ceiling is £0.012 in and £0.06 out per 1k.
const prices = priceBookFrom([
  {
    provider: 'openai',
    model: 'gpt-5',
    kind: 'chat',
    inPer1kGbp: '0.001',
    outPer1kGbp: '0.06',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
  },
  {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    kind: 'chat',
    inPer1kGbp: '0.012',
    outPer1kGbp: '0.008',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
  },
]);

function deps(providers: ReturnType<typeof scriptedProviders>): AgentTestRunDeps {
  return {
    keys,
    adapters: (provider) => providers.adapters[provider],
    fakeProviders: false,
    prices: async () => prices,
    clock,
  };
}

async function save(w: World, test: SaveAgentTestInput['test']) {
  return saveAgentTest(w.actor, w.ws as never, w.agentId, { test });
}

async function queueRun(w: World): Promise<AgentTestRunJob> {
  await runAgentTests(w.actor, w.ws as never, w.agentId, {}, { queue: w.queue });
  const job = w.queue.sent.filter((j) => j.queue === QUEUE_NAMES.agentTestRun).at(-1);
  if (!job) throw new Error('no agent.test_run job');
  return job.data as AgentTestRunJob;
}

const attempt = { lastAttempt: false, signal };

async function resultsOf(w: World, testRunId: string) {
  return withTenant(w.tenant, (tx) =>
    tx
      .select()
      .from(agentTestResults)
      .where(eq(agentTestResults.testRunId, testRunId as never))
      .orderBy(asc(agentTestResults.position)),
  );
}

async function runOf(w: World, testRunId: string) {
  const [run] = await withTenant(w.tenant, (tx) =>
    tx
      .select()
      .from(agentTestRuns)
      .where(eq(agentTestRuns.id, testRunId as never)),
  );
  return run;
}

const checkInArgs = {
  reservationId: 'AA-24811',
  guestName: '[guestName]',
  requestedTime: '11:00',
  reason: 'Flight lands early',
  conversationId: 'conv-test',
};

describe('agent test runs (D-288 to D-290)', () => {
  it('runs each test in test mode, checks it, asks the judge and records the cost', async () => {
    const w = await world();
    await save(w, {
      name: 'Early check-in answer',
      message: 'Can I check in at 11:00?',
      guest: { name: 'Amelia Hart', reservationId: 'AA-24811' },
      expect: { action: 'reply', replyIncludes: ['11:00'], replyExcludes: ['guaranteed'] },
    });
    await save(w, {
      name: 'Early check-in request',
      message: 'Please ask the team if I can arrive at 11:00, my flight lands early.',
      guest: { name: 'Amelia Hart', reservationId: 'AA-24811' },
      expect: {
        action: 'contract',
        contract: 'guest.checkin.early_request',
        arguments: [
          { field: 'requestedTime', value: '11:00' },
          { field: 'guestName', value: 'Amelia Hart' },
        ],
      },
    });
    await save(w, {
      name: 'Badly formed request',
      message: 'Could I check in at 11am?',
      expect: { action: 'contract', contract: 'guest.checkin.early_request' },
    });
    await save(w, {
      name: 'Apology',
      message: 'The shower is cold again.',
      history: [
        { from: 'guest', text: 'The shower was cold yesterday.' },
        { from: 'agent', text: 'Sorry, I have told the team.' },
      ],
      expect: { judge: 'Apologises and says the team will look at it' },
    });

    const requests: CompletionRequest[] = [];
    const seen = (reply: ReturnType<typeof textReply>) => (request: CompletionRequest) => {
      requests.push(request);
      return reply;
    };
    const providers = scriptedProviders(
      [
        seen(textReply('Early check-in from 11:00 is £25, subject to availability.')),
        seen(
          toolCallReply('guest.checkin.early_request', checkInArgs, { text: 'Asked the team.' }),
        ),
        seen(
          toolCallReply('guest.checkin.early_request', { ...checkInArgs, requestedTime: '11am' }),
        ),
        seen(textReply('Sorry about the shower, the team will look at it today.')),
        seen(jsonReply({ pass: true, reason: 'It apologises and says the team will look at it.' })),
      ],
      { prices },
    );
    const job = await queueRun(w);
    expect(await runAgentTestRun(job, deps(providers), attempt)).toEqual({
      kind: 'completed',
      passed: 3,
      failed: 1,
      errored: 0,
    });

    const results = await resultsOf(w, job.testRunId);
    expect(results.map((r) => [r.name, r.status, r.action])).toEqual([
      ['Early check-in answer', 'passed', 'answered'],
      ['Early check-in request', 'passed', 'called_contract'],
      ['Badly formed request', 'failed', 'blocked'],
      ['Apology', 'passed', 'answered'],
    ]);
    const [answer, request, bad, apology] = results;
    expect(answer?.reply).toBe('Early check-in from 11:00 is £25, subject to availability.');
    // Personal data is masked for the model and unmasked in the captured call (FR-45).
    expect(request?.call).toEqual({
      contract: 'guest.checkin.early_request',
      args: { ...checkInArgs, guestName: 'Amelia Hart' },
    });
    expect(JSON.stringify(requests[1]?.messages)).not.toContain('Amelia Hart');
    expect(bad?.reason).toBe(
      'The gateway would refuse the arguments: requestedTime must be HH:MM.',
    );
    expect(apology?.checks).toEqual([
      {
        kind: 'judge',
        label: 'Judge: Apologises and says the team will look at it',
        pass: true,
        detail: 'It apologises and says the team will look at it.',
      },
    ]);
    // The earlier messages reach the model; the judge reads the rubric and a schema.
    expect(requests[3]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(requests[4]?.system).toBe(AGENT_TEST_JUDGE_RUBRIC);
    expect(requests[4]?.responseSchema).toBeDefined();
    expect(requests[4]?.temperature).toBe(0);
    // 120 tokens in and 40 out cost 0.384p at the ceiling; the apology test paid for its judge too.
    expect(answer?.costMicroPence).toBe(384_000);
    expect(apology?.costMicroPence).toBe(2 * (answer?.costMicroPence ?? 0));

    // Nothing left Weir: no event published, no message sent.
    const published = await withTenant(w.tenant, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.workspaceId, w.ws as never)),
    );
    expect(published).toEqual([]);
    const sent = await withTenant(w.tenant, (tx) =>
      tx
        .select()
        .from(conversationMessages)
        .where(eq(conversationMessages.workspaceId, w.ws as never)),
    );
    expect(sent).toEqual([]);

    const run = await runOf(w, job.testRunId);
    const total = results.reduce((sum, r) => sum + r.costMicroPence, 0);
    expect(run).toMatchObject({ status: 'completed', passed: 3, failed: 1, errored: 0 });
    expect(run?.costMicroPence).toBe(total);
    // Test spend counts toward the agent's budget (D-288).
    const spend = await withTenant(w.tenant, (tx) =>
      agentSpendToday(tx, {
        orgId: w.tenant.orgId,
        workspaceId: w.ws as never,
        agentIds: [w.agentId],
        now: clock.now(),
      }),
    );
    expect(spend.get(w.agentId)?.spentMicroPence).toBe(total);

    const ledger = await withTenant(w.tenant, (tx) =>
      tx
        .select({
          type: ledgerEntries.type,
          summary: ledgerEntries.summary,
          payload: ledgerEntries.payload,
        })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'agent.tests_ran')),
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.summary).toBe('Guest Experience tests: 3 of 4 passed');
    expect(ledger[0]?.payload).toMatchObject({ trigger: 'manual', passed: 3, failed: 1, total: 4 });
    expect(JSON.stringify(ledger)).not.toContain('shower');

    // A retried job finds the run settled and does nothing.
    expect(await runAgentTestRun(job, deps(scriptedProviders()), attempt)).toEqual({
      kind: 'already_settled',
    });
  });

  it('captures a call to a contract the agent is not granted as blocked', async () => {
    const w = await world();
    await save(w, {
      name: 'Move booking',
      message: 'Can you move my booking to start tomorrow?',
      expect: { action: 'contract', contract: 'booking.amend' },
    });
    const providers = scriptedProviders([
      toolCallReply(
        'booking.amend',
        { reservationId: 'AA-24811', arrival: '2026-12-09' },
        { text: 'Done, your booking now starts tomorrow.' },
      ),
    ]);
    const job = await queueRun(w);
    expect(await runAgentTestRun(job, deps(providers), attempt)).toMatchObject({ failed: 1 });
    const [result] = await resultsOf(w, job.testRunId);
    expect(result).toMatchObject({
      status: 'failed',
      action: 'blocked',
      reason: AGENT_TEST_COPY.notGranted('booking.amend'),
      call: {
        contract: 'booking.amend',
        args: { reservationId: 'AA-24811', arrival: '2026-12-09' },
      },
    });
    // The model's promise is not what the guest would read.
    expect(result?.reply).not.toBe('Done, your booking now starts tomorrow.');
  });

  it('marks the judge as not checked when it is turned off', async () => {
    const w = await world();
    await save(w, { name: 'Apology', message: 'Cold shower.', expect: { judge: 'Apologises' } });
    await setAgentTestSettings(w.actor, w.ws as never, w.agentId, { judge: false });
    const providers = scriptedProviders([textReply('Sorry about that.')]);
    const job = await queueRun(w);
    expect(await runAgentTestRun(job, deps(providers), attempt)).toMatchObject({ passed: 1 });
    const [result] = await resultsOf(w, job.testRunId);
    expect(result?.checks).toEqual([
      expect.objectContaining({ kind: 'judge', pass: null, detail: AGENT_TEST_COPY.judgeOff }),
    ]);
    expect(providers.calls.filter((c) => c.kind === 'complete')).toHaveLength(1);
  });

  it('errors tests without calling the model once the agent is at its budget', async () => {
    const w = await world();
    await save(w, { name: 'Hello', message: 'Hello', expect: { action: 'reply' } });
    await save(w, { name: 'Parking', message: 'Is there parking?', expect: { action: 'reply' } });
    await withTenant(w.tenant, (tx) =>
      tx.update(agents).set({ dailyBudgetPence: 100 }).where(eq(agents.id, w.agentId)),
    );
    // The first test spends £1.44 at the ceiling, over the £1 budget; the second is not run.
    const providers = scriptedProviders([textReply('Hello!', { in: 20_000, out: 20_000 })], {
      prices,
    });
    const job = await queueRun(w);
    expect(await runAgentTestRun(job, deps(providers), attempt)).toEqual({
      kind: 'completed',
      passed: 1,
      failed: 0,
      errored: 1,
    });
    const results = await resultsOf(w, job.testRunId);
    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ['passed', null],
      ['errored', AGENT_TEST_COPY.budget],
    ]);
    expect(providers.calls.filter((c) => c.kind === 'complete')).toHaveLength(1);
  });

  it('fails the run when the agent was deleted', async () => {
    const w = await world();
    await save(w, { name: 'Hello', message: 'Hello', expect: { action: 'reply' } });
    const job = await queueRun(w);
    await withTenant(w.tenant, (tx) =>
      tx
        .update(agents)
        .set({ deletedAt: clock.now().toISOString() })
        .where(eq(agents.id, w.agentId)),
    );
    expect(await runAgentTestRun(job, deps(scriptedProviders()), attempt)).toEqual({
      kind: 'failed',
      reason: AGENT_TEST_COPY.agentDeleted,
    });
    expect(await runOf(w, job.testRunId)).toMatchObject({ status: 'failed', errored: 1 });
  });
});
