// One run of an agent's tests (D-288 to D-290; the `agent.test_run` job). The console queued the
// run with a pending result per test (a copy of each test). This worker:
//
// 1. claims the run (`running`, one more attempt) and loads the agent, its granted contracts,
//    knowledge sources, the workspace policy and the suite's judge switch;
// 2. runs each pending test in order through the test entry point of the agent runtime
//    (runAgentTestTurn: nothing is published, no reply is sent), unless the agent has reached its
//    daily budget (the test errors without calling the model); checks the expectations and asks
//    the judge when the test has a plain-language expectation and the judge is on;
// 3. saves each result as soon as it is known, so a retried job runs only the tests left;
// 4. settles the run with its counts and cost and appends `agent.tests_ran` (counts only), in one
//    transaction.
//
// A failure a retry can help (provider outage, database) throws so pg-boss retries; on the last
// attempt the run is settled with what it has. Logs and spans carry IDs, counts and statuses only:
// never the tests' messages, replies or arguments.

import {
  type AgentId,
  type AgentTestCaseId,
  type AgentTestRunId,
  agentTestResults,
  agentTestRuns,
  agentTestSuites,
  type OrgId,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_TEST_COPY,
  AGENT_TEST_LIMITS,
  type AgentTestCheck,
  type AgentTestRunJob,
  type AgentTestSettledStatus,
  agentTestJudgeCheck,
  agentTestOutcome,
  agentTestRunLabel,
  DEFAULT_AGENT_TEST_SETTINGS,
  evaluateAgentTest,
  readAgentTestCase,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { judgeAgentTest } from './test-judge';
import { type AgentTestTurnDeps, runAgentTestTurn } from './test-turn';
import {
  isProvider,
  type LlmTurnAgent,
  readAgent,
  readGrantedContracts,
  readKnowledgeSources,
  readOrgTimeZone,
  readPolicy,
  spentToday,
} from './turn-store';

export type AgentTestRunDeps = AgentTestTurnDeps;

export interface AgentTestRunAttempt {
  /** pg-boss will not retry this job again: settle the run with what it has. */
  lastAttempt: boolean;
  signal: AbortSignal;
}

export type AgentTestRunOutcome =
  | { kind: 'missing' }
  | { kind: 'already_settled' }
  | { kind: 'completed'; passed: number; failed: number; errored: number }
  | { kind: 'failed'; reason: string };

const RUNNER_ACTOR = { kind: 'system', id: 'agent-tests', label: 'Agent tests' } as const;

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

interface PendingResult {
  caseId: AgentTestCaseId;
  name: string;
  definition: unknown;
}

interface ResultPatch {
  status: AgentTestSettledStatus;
  action?: (typeof agentTestResults.$inferInsert)['action'];
  reply?: string | null;
  call?: Record<string, unknown> | null;
  checks?: AgentTestCheck[];
  reason?: string | null;
  latencyMs?: number | null;
  provider?: string | null;
  model?: string | null;
  tokensIn?: number;
  tokensOut?: number;
  costMicroPence?: number;
  costUnknown?: boolean;
}

/** Saves one test's result once (a retried job never overwrites a settled result). */
async function saveResult(
  tx: Tx,
  testRunId: AgentTestRunId,
  caseId: AgentTestCaseId,
  patch: ResultPatch,
  startedAt: string,
  endedAt: string,
): Promise<void> {
  await tx
    .update(agentTestResults)
    .set({
      ...patch,
      ...(patch.reason ? { reason: cut(patch.reason, AGENT_TEST_LIMITS.reasonChars) } : {}),
      ...(patch.reply ? { reply: cut(patch.reply, AGENT_TEST_LIMITS.replyChars) } : {}),
      startedAt,
      endedAt,
    })
    .where(
      and(
        eq(agentTestResults.testRunId, testRunId),
        eq(agentTestResults.caseId, caseId),
        eq(agentTestResults.status, 'pending'),
      ),
    );
}

/** Settles the run: counts and cost from its results, `agent.tests_ran`; false if already settled. */
async function settleRun(
  tx: Tx,
  ctx: TenantCtx,
  input: {
    testRunId: AgentTestRunId;
    workspaceId: WorkspaceId;
    agent: { id: string; name: string };
    status: 'completed' | 'failed';
    reason: string | null;
    endedAt: string;
  },
): Promise<{ passed: number; failed: number; errored: number } | null> {
  const [totals] = await tx
    .select({
      passed: sql<number>`count(*) filter (where ${agentTestResults.status} = 'passed')::int`,
      failed: sql<number>`count(*) filter (where ${agentTestResults.status} = 'failed')::int`,
      errored: sql<number>`count(*) filter (where ${agentTestResults.status} = 'errored')::int`,
      tokensIn: sql<number>`coalesce(sum(${agentTestResults.tokensIn}), 0)::int`,
      tokensOut: sql<number>`coalesce(sum(${agentTestResults.tokensOut}), 0)::int`,
      cost: sql<string>`coalesce(sum(${agentTestResults.costMicroPence}), 0)::text`,
    })
    .from(agentTestResults)
    .where(eq(agentTestResults.testRunId, input.testRunId));
  const counts = {
    passed: totals?.passed ?? 0,
    failed: totals?.failed ?? 0,
    errored: totals?.errored ?? 0,
  };
  const costMicroPence = Number(totals?.cost ?? 0);
  const [run] = await tx
    .update(agentTestRuns)
    .set({
      status: input.status,
      reason: input.reason,
      ...counts,
      tokensIn: totals?.tokensIn ?? 0,
      tokensOut: totals?.tokensOut ?? 0,
      costMicroPence,
      endedAt: input.endedAt,
    })
    .where(and(eq(agentTestRuns.id, input.testRunId), eq(agentTestRuns.status, 'running')))
    .returning({
      total: agentTestRuns.total,
      trigger: agentTestRuns.trigger,
      agentVersion: agentTestRuns.agentVersion,
    });
  if (!run) return null;
  await append(tx, ctx, {
    workspaceId: input.workspaceId,
    type: 'agent.tests_ran',
    actor: RUNNER_ACTOR,
    subject: { kind: 'agent', id: input.agent.id },
    summary:
      input.status === 'failed'
        ? `${input.agent.name} tests could not run`
        : `${input.agent.name} tests: ${agentTestRunLabel({ total: run.total, passed: counts.passed })}`,
    payload: {
      testRunId: input.testRunId,
      trigger: run.trigger,
      agentVersion: run.agentVersion,
      status: input.status,
      total: run.total,
      ...counts,
      tokensIn: totals?.tokensIn ?? 0,
      tokensOut: totals?.tokensOut ?? 0,
      costMicroPence,
    },
  });
  return counts;
}

/** Marks every pending result errored with `reason` (the agent is gone, or the run gave up). */
async function errorPending(tx: Tx, testRunId: AgentTestRunId, reason: string, at: string) {
  await tx
    .update(agentTestResults)
    .set({ status: 'errored', reason, startedAt: at, endedAt: at })
    .where(and(eq(agentTestResults.testRunId, testRunId), eq(agentTestResults.status, 'pending')));
}

/** Runs (or resumes) one test run. Throws only when retrying the job can help. */
export async function runAgentTestRun(
  job: AgentTestRunJob,
  deps: AgentTestRunDeps,
  attempt: AgentTestRunAttempt,
): Promise<AgentTestRunOutcome> {
  const orgId = job.orgId as OrgId;
  const workspaceId = job.workspaceId as WorkspaceId;
  const agentId = job.agentId as AgentId;
  const testRunId = job.testRunId as AgentTestRunId;
  const ctx: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: RUNNER_ACTOR };
  return span(
    'agent.test_run',
    { orgId, workspaceId, 'weir.agent.id': agentId, 'weir.test_run.id': testRunId },
    async (s) => {
      const now = deps.clock.now().toISOString();
      const claimed = await withTenant(ctx, async (tx) => {
        const [run] = await tx
          .update(agentTestRuns)
          .set({
            status: 'running',
            attempts: sql`${agentTestRuns.attempts} + 1`,
            startedAt: sql`coalesce(${agentTestRuns.startedAt}, ${now}::timestamptz)`,
          })
          .where(
            and(
              eq(agentTestRuns.id, testRunId),
              eq(agentTestRuns.workspaceId, workspaceId),
              eq(agentTestRuns.agentId, agentId),
              inArray(agentTestRuns.status, ['queued', 'running']),
            ),
          )
          .returning({ id: agentTestRuns.id });
        if (!run) {
          const [exists] = await tx
            .select({ id: agentTestRuns.id })
            .from(agentTestRuns)
            .where(eq(agentTestRuns.id, testRunId));
          return exists ? ('settled' as const) : ('missing' as const);
        }
        const agent = await readAgent(tx, agentId);
        if (!agent || agent.deleted) {
          return { agent: null, reason: AGENT_TEST_COPY.agentDeleted } as const;
        }
        // D-256: a Jev follows its rules and has no model to test.
        if (agent.kind !== 'llm') return { agent: null, reason: AGENT_TEST_COPY.notModel } as const;
        const [suite] = await tx
          .select({ judge: agentTestSuites.judge })
          .from(agentTestSuites)
          .where(eq(agentTestSuites.agentId, agentId));
        return {
          agent,
          judge: suite?.judge ?? DEFAULT_AGENT_TEST_SETTINGS.judge,
          policy: await readPolicy(tx, workspaceId),
          timeZone: await readOrgTimeZone(tx, orgId),
          contracts: await readGrantedContracts(tx, workspaceId, agentId),
          sources: await readKnowledgeSources(tx, workspaceId, agentId),
          pending: (await tx
            .select({
              caseId: agentTestResults.caseId,
              name: agentTestResults.name,
              definition: agentTestResults.definition,
            })
            .from(agentTestResults)
            .where(
              and(
                eq(agentTestResults.testRunId, testRunId),
                eq(agentTestResults.status, 'pending'),
              ),
            )
            .orderBy(asc(agentTestResults.position))) as PendingResult[],
        } as const;
      });
      if (claimed === 'missing') return { kind: 'missing' };
      if (claimed === 'settled') return { kind: 'already_settled' };

      if (!claimed.agent) {
        const settled = await withTenant(ctx, async (tx) => {
          await errorPending(tx, testRunId, claimed.reason, now);
          return settleRun(tx, ctx, {
            testRunId,
            workspaceId,
            agent: { id: agentId, name: 'Agent' },
            status: 'failed',
            reason: claimed.reason,
            endedAt: deps.clock.now().toISOString(),
          });
        });
        return settled ? { kind: 'failed', reason: claimed.reason } : { kind: 'already_settled' };
      }

      const { agent } = claimed;
      for (const pending of claimed.pending) {
        await runOne(
          pending,
          { ...claimed, agent },
          { orgId, workspaceId, agentId, testRunId },
          deps,
          attempt,
        );
      }

      const settled = await withTenant(ctx, (tx) =>
        settleRun(tx, ctx, {
          testRunId,
          workspaceId,
          agent,
          status: 'completed',
          reason: null,
          endedAt: deps.clock.now().toISOString(),
        }),
      );
      if (!settled) return { kind: 'already_settled' };
      s.setAttributes({
        'weir.test_run.passed': settled.passed,
        'weir.test_run.failed': settled.failed,
        'weir.test_run.errored': settled.errored,
      });
      deps.logger?.info({ testRunId, agentId, ...settled }, 'agent test run completed');
      return { kind: 'completed', ...settled };
    },
  );
}

interface RunIds {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  agentId: AgentId;
  testRunId: AgentTestRunId;
}

interface Loaded {
  agent: LlmTurnAgent;
  judge: boolean;
  policy: Awaited<ReturnType<typeof readPolicy>>;
  timeZone: string;
  contracts: Awaited<ReturnType<typeof readGrantedContracts>>;
  sources: Awaited<ReturnType<typeof readKnowledgeSources>>;
}

/** Runs one test and saves its result (D-288, D-289). */
async function runOne(
  pending: PendingResult,
  loaded: Loaded,
  ids: RunIds,
  deps: AgentTestRunDeps,
  attempt: AgentTestRunAttempt,
): Promise<void> {
  const ctx: TenantCtx = { orgId: ids.orgId, workspaceIds: [ids.workspaceId], actor: RUNNER_ACTOR };
  const startedAt = deps.clock.now();
  const save = (patch: ResultPatch) =>
    withTenant(ctx, (tx) =>
      saveResult(
        tx,
        ids.testRunId,
        pending.caseId,
        patch,
        startedAt.toISOString(),
        deps.clock.now().toISOString(),
      ),
    );
  const test = readAgentTestCase(pending.name, pending.definition);
  if (!test) {
    await save({ status: 'errored', reason: AGENT_TEST_COPY.unreadable });
    return;
  }
  // D-288: tests spend the agent's budget; at the budget a test does not call the model.
  const spent = await withTenant(ctx, (tx) =>
    spentToday(
      tx,
      { orgId: ids.orgId, workspaceId: ids.workspaceId, agentId: ids.agentId },
      startedAt,
    ),
  );
  if (spent >= loaded.agent.dailyBudgetPence * 1_000_000) {
    await save({ status: 'errored', reason: AGENT_TEST_COPY.budget });
    return;
  }

  const turn = await runAgentTestTurn(
    {
      orgId: ids.orgId,
      workspaceId: ids.workspaceId,
      agent: loaded.agent,
      contracts: loaded.contracts,
      sources: loaded.sources,
      policy: loaded.policy,
      timeZone: loaded.timeZone,
      test,
      keyPrefix: `test:${ids.testRunId}:${pending.caseId}`,
      lastAttempt: attempt.lastAttempt,
      signal: attempt.signal,
    },
    deps,
  );
  const usage = {
    provider: turn.provider,
    model: turn.model,
    tokensIn: turn.tokensIn,
    tokensOut: turn.tokensOut,
    costMicroPence: turn.costMicroPence,
    costUnknown: turn.costUnknown,
  };
  const { observation } = turn;
  const outcome = {
    action: observation.action,
    reply: observation.reply,
    call: observation.call,
    latencyMs: observation.latencyMs,
  };
  if (turn.error) {
    await save({ status: 'errored', reason: turn.error, ...outcome, ...usage });
    return;
  }

  const checks = evaluateAgentTest(test.expect, observation);
  if (test.expect.judge) {
    if (!loaded.judge) {
      checks.push(agentTestJudgeCheck(test.expect.judge, 'off'));
    } else if (turn.provider && turn.model && isProvider(turn.provider)) {
      const judged = await judgeAgentTest(
        {
          orgId: ids.orgId,
          target: { provider: turn.provider, model: turn.model },
          expectation: test.expect.judge,
          message: test.message,
          observation,
          masker: turn.masker,
          lastAttempt: attempt.lastAttempt,
          signal: attempt.signal,
        },
        deps,
      );
      checks.push(agentTestJudgeCheck(test.expect.judge, judged.verdict));
      usage.tokensIn += judged.tokensIn;
      usage.tokensOut += judged.tokensOut;
      usage.costMicroPence += judged.costMicroPence;
      usage.costUnknown = usage.costUnknown || judged.costUnknown;
    } else {
      checks.push(agentTestJudgeCheck(test.expect.judge, 'failed'));
    }
  }
  await save({
    status: agentTestOutcome(checks),
    ...outcome,
    checks,
    reason: observation.blockedReason,
    ...usage,
  });
}

/**
 * The last attempt failed with an error nothing handled: settle the run as failed so it stops
 * blocking new runs (D-290). Pending tests are marked errored.
 */
export async function failAgentTestRun(
  job: AgentTestRunJob,
  deps: Pick<AgentTestRunDeps, 'clock'>,
): Promise<void> {
  const orgId = job.orgId as OrgId;
  const workspaceId = job.workspaceId as WorkspaceId;
  const testRunId = job.testRunId as AgentTestRunId;
  const ctx: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: RUNNER_ACTOR };
  const at = deps.clock.now().toISOString();
  await withTenant(ctx, async (tx) => {
    const agent = await readAgent(tx, job.agentId as AgentId);
    await errorPending(tx, testRunId, AGENT_TEST_COPY.runFailed, at);
    // A run that never started is claimed first, so settleRun's guard holds.
    await tx
      .update(agentTestRuns)
      .set({ status: 'running' })
      .where(and(eq(agentTestRuns.id, testRunId), eq(agentTestRuns.status, 'queued')));
    await settleRun(tx, ctx, {
      testRunId,
      workspaceId,
      agent: agent ?? { id: job.agentId, name: 'Agent' },
      status: 'failed',
      reason: AGENT_TEST_COPY.runFailed,
      endedAt: at,
    });
  });
}
