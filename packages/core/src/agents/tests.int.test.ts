// Agent test suites service against the real migrations and roles (D-287 to D-290; SEC-01): saving,
// renaming and removing tests with their ledger entries, roles, the suite switches, queuing runs
// (refused while one is running), the comparison with the previous run, the header summary, runs
// queued after a change to the agent, and tenant isolation.

import {
  type AgentId,
  type AgentTestRunId,
  agents,
  agentTestResults,
  agentTestRuns,
  closeDatabase,
  configureDatabase,
  type JobQueue,
  newId,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import {
  AGENT_TEST_COPY,
  Conflict,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { AgentActor } from './access';
import { updateAgent } from './manage';
import {
  deleteAgentTest,
  getAgentTestRun,
  getAgentTests,
  runAgentTests,
  runAgentTestsAfterChange,
  saveAgentTest,
  setAgentTestSettings,
} from './tests';

const { ledgerEntries } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@agent-tests.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): AgentActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

/** Records sends instead of queuing (runAgentTests takes a queue). */
function recordingQueue() {
  const sent: { queue: string; data: Record<string, unknown>; key: string | undefined }[] = [];
  const queue: JobQueue = {
    async send(_tx, name, data, options) {
      sent.push({ queue: name, data, key: options?.singletonKey });
      return `job-${sent.length}`;
    },
    async schedule() {
      return 'job';
    },
    async cancelQueued() {
      return 0;
    },
  };
  return { queue, sent };
}

let agentCounter = 0;
async function addAgent(created: SignUpCreated): Promise<AgentId> {
  agentCounter += 1;
  const id = newId('ag');
  await withTenant(actorOf(created).tenant, (tx) =>
    tx.insert(agents).values({
      id,
      orgId: created.orgId,
      workspaceId: created.workspaceId,
      name: `Guest Experience ${agentCounter}`,
      purpose: 'Front line for guest conversations.',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      systemPrompt: 'You are Guest Experience.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 4000,
    }),
  );
  return id;
}

const earlyCheckIn = {
  name: 'Early check-in',
  message: 'Can I check in at 11am on Friday? My booking is AA-26001.',
  guest: { name: 'Jane Smith', reservationId: 'AA-26001' },
  expect: { action: 'reply' as const, replyIncludes: ['11:00'] },
};

/** Settles a run as the engine would: each result's status, then the run's counts. */
async function settle(
  created: SignUpCreated,
  testRunId: AgentTestRunId,
  statuses: ('passed' | 'failed' | 'errored')[],
  endedAt: string,
) {
  await withTenant(actorOf(created).tenant, async (tx) => {
    const rows = await tx
      .select({ caseId: agentTestResults.caseId, position: agentTestResults.position })
      .from(agentTestResults)
      .where(eq(agentTestResults.testRunId, testRunId))
      .orderBy(agentTestResults.position);
    for (const [i, row] of rows.entries()) {
      await tx
        .update(agentTestResults)
        .set({
          status: statuses[i] ?? 'passed',
          action: 'answered',
          reply: 'From 11:00, yes.',
          checks: [{ kind: 'action', label: 'Replies', pass: true, detail: 'The agent replied.' }],
          costMicroPence: 1_000,
          startedAt: endedAt,
          endedAt,
        })
        .where(
          and(eq(agentTestResults.testRunId, testRunId), eq(agentTestResults.caseId, row.caseId)),
        );
    }
    await tx
      .update(agentTestRuns)
      .set({
        status: 'completed',
        passed: statuses.filter((s) => s === 'passed').length,
        failed: statuses.filter((s) => s === 'failed').length,
        errored: statuses.filter((s) => s === 'errored').length,
        endedAt,
      })
      .where(eq(agentTestRuns.id, testRunId));
  });
}

async function ledgerTypes(created: SignUpCreated, agentId: string) {
  const rows = await withTenant(actorOf(created).tenant, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        subject: ledgerEntries.subject,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, created.workspaceId))
      .orderBy(ledgerEntries.seq),
  );
  return rows.filter((r) => r.subject.id === agentId);
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to fail.');
}

describe('agent test suites (D-287 to D-290)', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Arvel Apartments');
    bravo = await signUp('Bravo Stays');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('saves, changes and removes tests, with ledger entries that hold no conversation', async () => {
    const owner = actorOf(acme);
    const agentId = await addAgent(acme);
    const saved = await saveAgentTest(owner, acme.workspaceId, agentId, { test: earlyCheckIn });
    expect(saved).toMatchObject({ name: 'Early check-in', test: { channel: 'webchat' } });

    const tests = await getAgentTests(actorOf(acme, 'viewer'), acme.workspaceId, agentId);
    expect(tests.cases).toHaveLength(1);
    expect(tests.cases[0]).toMatchObject({ id: saved.id, latest: null, change: 'not_run' });
    expect(tests.settings).toEqual({ runAfterChange: false, judge: true });
    expect(tests.summary).toEqual({ total: 1, failing: 0 });

    // Names are unique per agent, ignoring case.
    const taken = await failure(
      saveAgentTest(owner, acme.workspaceId, agentId, {
        test: { ...earlyCheckIn, name: 'EARLY CHECK-IN' },
      }),
    );
    expect(taken).toBeInstanceOf(ValidationFailed);
    expect((taken as ValidationFailed).issues[0]?.path).toBe('test.name');

    const renamed = await saveAgentTest(owner, acme.workspaceId, agentId, {
      id: saved.id,
      expectedUpdatedAt: saved.updatedAt,
      test: { ...earlyCheckIn, name: 'Early check-in on Friday' },
    });
    expect(renamed.name).toBe('Early check-in on Friday');
    // A form read before the rename is stale.
    expect(
      await failure(
        saveAgentTest(owner, acme.workspaceId, agentId, {
          id: saved.id,
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
          test: earlyCheckIn,
        }),
      ),
    ).toBeInstanceOf(Conflict);

    await deleteAgentTest(owner, acme.workspaceId, agentId, saved.id);
    expect(
      await failure(deleteAgentTest(owner, acme.workspaceId, agentId, saved.id)),
    ).toBeInstanceOf(NotFound);

    const entries = await ledgerTypes(acme, agentId);
    expect(entries.map((e) => e.type)).toEqual([
      'agent.test_saved',
      'agent.test_saved',
      'agent.test_removed',
    ]);
    const text = JSON.stringify(entries);
    expect(text).not.toContain('AA-26001');
    expect(text).not.toContain('Jane Smith');
    expect(text).not.toContain('11am');
  });

  it('lets only writers save tests and change the switches', async () => {
    const agentId = await addAgent(acme);
    const viewer = actorOf(acme, 'viewer');
    expect(
      await failure(saveAgentTest(viewer, acme.workspaceId, agentId, { test: earlyCheckIn })),
    ).toBeInstanceOf(Forbidden);
    expect(
      await failure(setAgentTestSettings(viewer, acme.workspaceId, agentId, { judge: false })),
    ).toBeInstanceOf(Forbidden);
    expect(await failure(runAgentTests(viewer, acme.workspaceId, agentId))).toBeInstanceOf(
      Forbidden,
    );

    const owner = actorOf(acme);
    expect(await setAgentTestSettings(owner, acme.workspaceId, agentId, { judge: false })).toEqual({
      runAfterChange: false,
      judge: false,
    });
    // Unchanged: nothing more is written.
    await setAgentTestSettings(owner, acme.workspaceId, agentId, { judge: false });
    const entries = await ledgerTypes(acme, agentId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: 'agent.tests_updated',
      payload: {
        before: { runAfterChange: false, judge: true },
        after: { runAfterChange: false, judge: false },
      },
    });
  });

  it('queues runs one at a time, and compares each test with the run before', async () => {
    const owner = actorOf(acme);
    const agentId = await addAgent(acme);
    const { queue, sent } = recordingQueue();
    const deps = { queue };

    expect(await failure(runAgentTests(owner, acme.workspaceId, agentId, {}, deps))).toMatchObject({
      detail: AGENT_TEST_COPY.noCases,
    });

    const first = await saveAgentTest(owner, acme.workspaceId, agentId, { test: earlyCheckIn });
    const second = await saveAgentTest(owner, acme.workspaceId, agentId, {
      test: { name: 'Late checkout', message: 'Can I leave at 1pm?', expect: {} },
    });

    const run1 = await runAgentTests(owner, acme.workspaceId, agentId, {}, deps);
    expect(run1).toMatchObject({
      trigger: 'manual',
      status: 'queued',
      total: 2,
      agentVersion: null,
    });
    expect(sent).toEqual([
      {
        queue: 'agent.test_run',
        data: {
          orgId: acme.orgId,
          workspaceId: acme.workspaceId,
          agentId,
          testRunId: run1.id,
        },
        key: agentId,
      },
    ]);
    // One run at a time per agent.
    expect(await failure(runAgentTests(owner, acme.workspaceId, agentId, {}, deps))).toMatchObject({
      detail: AGENT_TEST_COPY.alreadyRunning,
    });

    const queued = await getAgentTests(owner, acme.workspaceId, agentId, deps);
    expect(queued.active).toBe(true);
    expect(queued.latestRun?.results.map((r) => [r.name, r.status, r.test?.message])).toEqual([
      ['Early check-in', 'pending', earlyCheckIn.message],
      ['Late checkout', 'pending', 'Can I leave at 1pm?'],
    ]);

    await settle(acme, run1.id as AgentTestRunId, ['passed', 'failed'], '2026-12-08T09:00:00.000Z');
    // One test on its own.
    const run2 = await runAgentTests(owner, acme.workspaceId, agentId, { caseId: first.id }, deps);
    expect(run2.total).toBe(1);
    await settle(acme, run2.id as AgentTestRunId, ['failed'], '2026-12-08T09:30:00.000Z');

    const tests = await getAgentTests(owner, acme.workspaceId, agentId, deps);
    expect(tests.active).toBe(false);
    expect(tests.cases.map((c) => [c.id, c.latest?.status, c.change])).toEqual([
      [first.id, 'failed', 'newly_failing'],
      [second.id, 'failed', 'new'],
    ]);
    expect(tests.summary).toEqual({ total: 2, failing: 2 });
    expect(tests.runs.map((r) => r.id)).toEqual([run2.id, run1.id]);
    expect(tests.latestRun?.id).toBe(run2.id);

    const older = await getAgentTestRun(owner, acme.workspaceId, agentId, run1.id);
    expect(older.results.map((r) => [r.name, r.status, r.reply])).toEqual([
      ['Early check-in', 'passed', 'From 11:00, yes.'],
      ['Late checkout', 'failed', 'From 11:00, yes.'],
    ]);

    // A removed test leaves its results readable and drops out of the summary.
    await deleteAgentTest(owner, acme.workspaceId, agentId, second.id);
    const after = await getAgentTests(owner, acme.workspaceId, agentId, deps);
    expect(after.summary).toEqual({ total: 1, failing: 1 });
    expect((await getAgentTestRun(owner, acme.workspaceId, agentId, run1.id)).results).toHaveLength(
      2,
    );

    // A run left queued for hours (its job gave up) no longer blocks a new one.
    const stuck = await runAgentTests(owner, acme.workspaceId, agentId, {}, deps);
    const later = { queue, now: () => new Date(Date.now() + 5 * 3_600_000) };
    await withTenant(owner.tenant, (tx) =>
      tx
        .update(agentTestRuns)
        .set({ status: 'running' })
        .where(eq(agentTestRuns.id, stuck.id as AgentTestRunId)),
    );
    expect((await runAgentTests(owner, acme.workspaceId, agentId, {}, later)).status).toBe(
      'queued',
    );
  });

  it('queues a run after a change when the suite asks for it, and only one while one waits', async () => {
    const owner = actorOf(acme);
    const agentId = await addAgent(acme);
    await saveAgentTest(owner, acme.workspaceId, agentId, { test: earlyCheckIn });
    const runsOf = () =>
      withTenant(owner.tenant, (tx) =>
        tx
          .select({
            trigger: agentTestRuns.trigger,
            status: agentTestRuns.status,
            agentVersion: agentTestRuns.agentVersion,
          })
          .from(agentTestRuns)
          .where(eq(agentTestRuns.agentId, agentId))
          .orderBy(agentTestRuns.createdAt),
      );
    const config = async () => {
      const [row] = await withTenant(owner.tenant, (tx) =>
        tx.select().from(agents).where(eq(agents.id, agentId)),
      );
      if (!row) throw new Error('missing agent');
      return {
        expectedUpdatedAt: row.updatedAt,
        name: row.name,
        purpose: row.purpose,
        provider: 'anthropic' as const,
        model: row.model ?? '',
        systemPrompt: row.systemPrompt ?? '',
        temperature: row.temperature ?? 0,
        maxTokens: row.maxTokens ?? 0,
        dailyBudgetPence: row.dailyBudgetPence ?? 0,
      };
    };

    // Off by default: a change queues nothing.
    await updateAgent(owner, acme.workspaceId, agentId, {
      ...(await config()),
      systemPrompt: 'You are Guest Experience. Be brief.',
    });
    expect(await runsOf()).toEqual([]);

    await setAgentTestSettings(owner, acme.workspaceId, agentId, { runAfterChange: true });
    await updateAgent(owner, acme.workspaceId, agentId, {
      ...(await config()),
      systemPrompt: 'You are Guest Experience. Be very brief.',
    });
    // The run tests the version the change created (D-261).
    expect(await runsOf()).toEqual([
      { trigger: 'change', status: 'queued', agentVersion: expect.any(Number) },
    ]);

    // A second change while that run waits: the waiting run tests the latest configuration.
    await updateAgent(owner, acme.workspaceId, agentId, {
      ...(await config()),
      temperature: 0.4,
    });
    expect(await runsOf()).toHaveLength(1);

    // A version passes its number.
    const { queue } = recordingQueue();
    await withTenant(owner.tenant, (tx) =>
      tx
        .update(agentTestRuns)
        .set({ status: 'completed' })
        .where(eq(agentTestRuns.agentId, agentId)),
    );
    const id = await withTenant(owner.tenant, (tx) =>
      runAgentTestsAfterChange(
        tx,
        owner.tenant,
        { workspaceId: acme.workspaceId, agentId, agentVersion: 3 },
        { queue },
      ),
    );
    expect(id).toMatch(/^atr_/);
    expect((await runsOf()).at(-1)).toEqual({
      trigger: 'change',
      status: 'queued',
      agentVersion: 3,
    });
  });

  it('keeps tests inside the tenant', async () => {
    const owner = actorOf(acme);
    const agentId = await addAgent(acme);
    const saved = await saveAgentTest(owner, acme.workspaceId, agentId, { test: earlyCheckIn });
    const intruder = actorOf(bravo);
    expect(await failure(getAgentTests(intruder, acme.workspaceId, agentId))).toBeInstanceOf(
      NotFound,
    );
    expect(await failure(getAgentTests(intruder, bravo.workspaceId, agentId))).toBeInstanceOf(
      NotFound,
    );
    expect(
      await failure(deleteAgentTest(intruder, bravo.workspaceId, agentId, saved.id)),
    ).toBeInstanceOf(NotFound);
    expect(
      await failure(
        runAgentTests(intruder, bravo.workspaceId, agentId, {}, { queue: recordingQueue().queue }),
      ),
    ).toBeInstanceOf(NotFound);
    // Still there for its owner.
    expect((await getAgentTests(owner, acme.workspaceId, agentId)).cases).toHaveLength(1);
  });
});
