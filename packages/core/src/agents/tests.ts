// Agent test suites (D-287 to D-290): the Tests tab's reads and saves, and queuing test runs.
//
// - Tests are saved conversations with expectations (`agentTestCaseInputSchema`). Saving or
//   removing one needs `agents:write` and writes `agent.test_saved` or `agent.test_removed`.
// - The suite's switches ("Run tests after each change", "Judge expectations") write
//   `agent.tests_updated` with before and after.
// - A run copies the tests it covers into pending results and queues one `agent.test_run` job in
//   the same transaction (D-103); the engine runs them in test mode (D-288) and settles the run.
//   One run is queued or running per agent; a manual run is refused while one is.
// - `runAgentTestsAfterChange` queues a run inside the transaction of a change to the agent when
//   the suite asks for it. It is called by the Configuration and Access saves and, after the
//   merge with agent versions, by version creation with the version number.
//
// Test definitions, replies and captured calls are test data the team wrote: they stay inside the
// tenant and never reach the ledger, logs or spans (names, counts and IDs only).

import {
  type AgentId,
  type AgentTestCaseId,
  type AgentTestRunId,
  agents,
  agentTestCases,
  agentTestResults,
  agentTestRuns,
  agentTestSuites,
  isId,
  type JobQueue,
  jobQueue,
  newId,
  type OrgId,
  startJobQueue,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  AGENT_TEST_COPY,
  AGENT_TEST_LIMITS,
  type AgentTestCase,
  type AgentTestChange,
  type AgentTestCheck,
  type AgentTestObservedAction,
  type AgentTestResultStatus,
  type AgentTestRunStatus,
  type AgentTestRunTrigger,
  type AgentTestSettings,
  type AgentTestSettledStatus,
  agentTestChange,
  agentTestDefinition,
  Conflict,
  DEFAULT_AGENT_TEST_SETTINGS,
  NotFound,
  QUEUE_NAMES,
  type RunAgentTestsInput,
  readAgentTestCase,
  readAgentTestChecks,
  runAgentTestsSchema,
  type SaveAgentTestInput,
  saveAgentTestSchema,
  type UpdateAgentTestSettingsInput,
  updateAgentTestSettingsSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';

const UNIQUE_VIOLATION = '23505';

/**
 * A queued or running run older than this is treated as abandoned (its job ran out of retries
 * without settling it), so it no longer blocks new runs (D-290).
 */
export const AGENT_TEST_RUN_STALE_MS = 4 * 3_600_000;

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

/** A saved test on the Tests tab, with its latest result and how it compares with the one before. */
export interface AgentTestCaseView {
  id: string;
  name: string;
  /** Null when the stored definition no longer reads (it can be saved again). */
  test: AgentTestCase | null;
  updatedAt: string;
  latest: {
    testRunId: string;
    status: AgentTestSettledStatus;
    endedAt: string | null;
  } | null;
  change: AgentTestChange;
}

/** A run of an agent's tests. */
export interface AgentTestRunView {
  id: string;
  agentVersion: number | null;
  trigger: AgentTestRunTrigger;
  status: AgentTestRunStatus;
  reason: string | null;
  total: number;
  passed: number;
  failed: number;
  errored: number;
  costMicroPence: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** One test in one run. */
export interface AgentTestResultView {
  caseId: string;
  name: string;
  position: number;
  status: AgentTestResultStatus;
  action: AgentTestObservedAction | null;
  reply: string | null;
  call: { contract: string; args: Record<string, unknown> } | null;
  checks: AgentTestCheck[];
  reason: string | null;
  latencyMs: number | null;
  provider: string | null;
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
  costUnknown: boolean;
  /** The test as it ran (null when the copy no longer reads). */
  test: AgentTestCase | null;
}

export interface AgentTestRunDetail extends AgentTestRunView {
  results: AgentTestResultView[];
}

/** Everything the Tests tab and the header badge show (D-290). */
export interface AgentTests {
  settings: AgentTestSettings;
  cases: AgentTestCaseView[];
  /** The newest runs, newest first (AGENT_TEST_LIMITS.runsShown). */
  runs: AgentTestRunView[];
  /** The newest run with its results. */
  latestRun: AgentTestRunDetail | null;
  /** A run is queued or running: the tab polls and "Run" is disabled. */
  active: boolean;
  /** The header badge: tests whose latest result failed or errored, of the current tests. */
  summary: { total: number; failing: number };
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

function assertCaseId(caseId: unknown): asserts caseId is AgentTestCaseId {
  if (!isId('atc', caseId)) throw new NotFound(AGENT_TEST_COPY.notFound);
}

function assertRunId(testRunId: unknown): asserts testRunId is AgentTestRunId {
  if (!isId('atr', testRunId)) throw new NotFound(AGENT_TEST_COPY.runNotFound);
}

interface TestAgent {
  id: AgentId;
  name: string;
}

/** The agent (not deleted) in the workspace; locked for the transaction when `lock`. */
async function readTestAgent(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  lock = false,
): Promise<TestAgent> {
  const query = tx
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw new NotFound(AGENT_COPY.notFound);
  return row;
}

async function readSettings(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentTestSettings> {
  const [row] = await tx
    .select({ runAfterChange: agentTestSuites.runAfterChange, judge: agentTestSuites.judge })
    .from(agentTestSuites)
    .where(and(eq(agentTestSuites.workspaceId, workspaceId), eq(agentTestSuites.agentId, agentId)));
  return row ?? { ...DEFAULT_AGENT_TEST_SETTINGS };
}

const runColumns = {
  id: agentTestRuns.id,
  agentVersion: agentTestRuns.agentVersion,
  trigger: agentTestRuns.trigger,
  status: agentTestRuns.status,
  reason: agentTestRuns.reason,
  total: agentTestRuns.total,
  passed: agentTestRuns.passed,
  failed: agentTestRuns.failed,
  errored: agentTestRuns.errored,
  costMicroPence: agentTestRuns.costMicroPence,
  createdAt: agentTestRuns.createdAt,
  startedAt: agentTestRuns.startedAt,
  endedAt: agentTestRuns.endedAt,
  updatedAt: agentTestRuns.updatedAt,
};

type RunRow = Pick<typeof agentTestRuns.$inferSelect, keyof typeof runColumns>;

const isActive = (run: Pick<RunRow, 'status' | 'updatedAt'>, now: Date) =>
  (run.status === 'queued' || run.status === 'running') &&
  now.getTime() - Date.parse(run.updatedAt) < AGENT_TEST_RUN_STALE_MS;

function runView(row: RunRow): AgentTestRunView {
  const { updatedAt: _updatedAt, ...view } = row;
  return view;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function callOf(value: unknown): AgentTestResultView['call'] {
  if (!isPlainObject(value) || typeof value.contract !== 'string') return null;
  return { contract: value.contract, args: isPlainObject(value.args) ? value.args : {} };
}

async function readResults(tx: Tx, testRunId: AgentTestRunId): Promise<AgentTestResultView[]> {
  const rows = await tx
    .select({
      caseId: agentTestResults.caseId,
      name: agentTestResults.name,
      position: agentTestResults.position,
      definition: agentTestResults.definition,
      status: agentTestResults.status,
      action: agentTestResults.action,
      reply: agentTestResults.reply,
      call: agentTestResults.call,
      checks: agentTestResults.checks,
      reason: agentTestResults.reason,
      latencyMs: agentTestResults.latencyMs,
      provider: agentTestResults.provider,
      model: agentTestResults.model,
      tokensIn: agentTestResults.tokensIn,
      tokensOut: agentTestResults.tokensOut,
      costMicroPence: agentTestResults.costMicroPence,
      costUnknown: agentTestResults.costUnknown,
    })
    .from(agentTestResults)
    .where(eq(agentTestResults.testRunId, testRunId))
    .orderBy(asc(agentTestResults.position));
  return rows.map(({ definition, call, checks, ...row }) => ({
    ...row,
    call: callOf(call),
    checks: readAgentTestChecks(checks),
    test: readAgentTestCase(row.name, definition),
  }));
}

/** Each case's two newest settled results (D-290: latest and the one before). */
async function latestResults(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<
  Map<string, { testRunId: string; status: AgentTestSettledStatus; endedAt: string | null }[]>
> {
  const result = await tx.execute<{
    case_id: string;
    test_run_id: string;
    status: AgentTestSettledStatus;
    ended_at: string | Date | null;
  }>(sql`
    select case_id, test_run_id, status, ended_at
      from (
        select r.case_id, r.test_run_id, r.status, r.ended_at,
               row_number() over (
                 partition by r.case_id
                 order by r.ended_at desc nulls last, r.created_at desc
               ) as n
          from agent_test_results r
         where r.workspace_id = ${workspaceId}
           and r.agent_id = ${agentId}
           and r.status <> 'pending'
      ) ranked
     where n <= 2
     order by case_id, n`);
  const byCase = new Map<
    string,
    { testRunId: string; status: AgentTestSettledStatus; endedAt: string | null }[]
  >();
  for (const row of result.rows) {
    const list = byCase.get(row.case_id) ?? [];
    const endedAt =
      row.ended_at === null
        ? null
        : row.ended_at instanceof Date
          ? row.ended_at.toISOString()
          : new Date(row.ended_at).toISOString();
    list.push({ testRunId: row.test_run_id, status: row.status, endedAt });
    byCase.set(row.case_id, list);
  }
  return byCase;
}

async function loadTests(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  now: Date,
): Promise<AgentTests> {
  const settings = await readSettings(tx, workspaceId, agentId);
  const caseRows = await tx
    .select({
      id: agentTestCases.id,
      name: agentTestCases.name,
      definition: agentTestCases.definition,
      updatedAt: agentTestCases.updatedAt,
    })
    .from(agentTestCases)
    .where(and(eq(agentTestCases.workspaceId, workspaceId), eq(agentTestCases.agentId, agentId)))
    .orderBy(asc(agentTestCases.createdAt), asc(agentTestCases.id));
  const latest = await latestResults(tx, workspaceId, agentId);
  const cases: AgentTestCaseView[] = caseRows.map((row) => {
    const [last, before] = latest.get(row.id) ?? [];
    return {
      id: row.id,
      name: row.name,
      test: readAgentTestCase(row.name, row.definition),
      updatedAt: row.updatedAt,
      latest: last ?? null,
      change: agentTestChange(last?.status ?? null, before?.status ?? null),
    };
  });
  const runRows = await tx
    .select(runColumns)
    .from(agentTestRuns)
    .where(and(eq(agentTestRuns.workspaceId, workspaceId), eq(agentTestRuns.agentId, agentId)))
    .orderBy(desc(agentTestRuns.createdAt), desc(agentTestRuns.id))
    .limit(AGENT_TEST_LIMITS.runsShown);
  const newest = runRows[0];
  const failing = cases.filter(
    (c) => c.latest?.status === 'failed' || c.latest?.status === 'errored',
  ).length;
  return {
    settings,
    cases,
    runs: runRows.map(runView),
    latestRun: newest ? { ...runView(newest), results: await readResults(tx, newest.id) } : null,
    active: runRows.some((run) => isActive(run, now)),
    summary: { total: cases.length, failing },
  };
}

export interface AgentTestDeps {
  /** Defaults to the system clock (stale runs, D-290). */
  now?: () => Date;
  /** Job producer for `agent.test_run`. Default: the shared pg-boss client. */
  queue?: JobQueue;
}

/** The Tests tab (D-290). Every member who can read the agent can read its tests. */
export async function getAgentTests(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  deps: AgentTestDeps = {},
): Promise<AgentTests> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  const now = deps.now?.() ?? new Date();
  return span('agent.tests', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      await readTestAgent(tx, workspaceId, agentId);
      return loadTests(tx, workspaceId, agentId, now);
    }),
  );
}

/** One run with its results (an older run on the Tests tab). */
export async function getAgentTestRun(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  testRunId: string,
): Promise<AgentTestRunDetail> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  assertRunId(testRunId);
  return span('agent.test_run', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      await readTestAgent(tx, workspaceId, agentId);
      const [row] = await tx
        .select(runColumns)
        .from(agentTestRuns)
        .where(
          and(
            eq(agentTestRuns.id, testRunId),
            eq(agentTestRuns.workspaceId, workspaceId),
            eq(agentTestRuns.agentId, agentId),
          ),
        );
      if (!row) throw new NotFound(AGENT_TEST_COPY.runNotFound);
      return { ...runView(row), results: await readResults(tx, row.id) };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Saves
// ---------------------------------------------------------------------------------------------

function pgCode(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

function nameTaken(error: unknown): boolean {
  const { code, constraint } = pgCode(error);
  return code === UNIQUE_VIOLATION && constraint === 'agent_test_cases_agent_name_unique';
}

/** The saved test, as the Tests tab shows it. */
export interface SavedAgentTest {
  id: string;
  name: string;
  test: AgentTestCase;
  updatedAt: string;
}

/**
 * "Save test" (D-287): adds a test, or changes one when `id` is given (a stale form is refused).
 * Needs `agents:write`; at most AGENT_TEST_LIMITS.casesPerAgent per agent; names unique per agent
 * ignoring case. Writes `agent.test_saved` (name only, never the conversation).
 */
export async function saveAgentTest(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: SaveAgentTestInput,
): Promise<SavedAgentTest> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(
    saveAgentTestSchema,
    input,
    'The test could not be saved. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const { name } = parsed.test;
  const definition = agentTestDefinition(parsed.test);
  return span('agent.test_save', { orgId: tenant.orgId, workspaceId }, async () => {
    try {
      return await withTenant(tenant, async (tx) => {
        const agent = await readTestAgent(tx, workspaceId, agentId, true);
        let id: AgentTestCaseId;
        let created = false;
        if (parsed.id) {
          const [row] = await tx
            .select({ id: agentTestCases.id, updatedAt: agentTestCases.updatedAt })
            .from(agentTestCases)
            .where(
              and(
                eq(agentTestCases.id, parsed.id as AgentTestCaseId),
                eq(agentTestCases.workspaceId, workspaceId),
                eq(agentTestCases.agentId, agentId),
              ),
            )
            .for('update');
          if (!row) throw new NotFound(AGENT_TEST_COPY.notFound);
          if (Date.parse(row.updatedAt) !== Date.parse(parsed.expectedUpdatedAt ?? '')) {
            throw new Conflict(AGENT_TEST_COPY.stale);
          }
          id = row.id;
          await tx
            .update(agentTestCases)
            .set({ name, definition, updatedBy: userOf(tenant) })
            .where(eq(agentTestCases.id, id));
        } else {
          const [counted] = await tx
            .select({ n: count() })
            .from(agentTestCases)
            .where(
              and(eq(agentTestCases.workspaceId, workspaceId), eq(agentTestCases.agentId, agentId)),
            );
          if ((counted?.n ?? 0) >= AGENT_TEST_LIMITS.casesPerAgent) {
            throw new ValidationFailed(AGENT_TEST_COPY.tooMany, [
              { path: 'test', message: AGENT_TEST_COPY.tooMany },
            ]);
          }
          id = newId('atc');
          created = true;
          await tx.insert(agentTestCases).values({
            id,
            orgId: tenant.orgId,
            workspaceId,
            agentId,
            name,
            definition,
            createdBy: userOf(tenant),
            updatedBy: userOf(tenant),
          });
        }
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.test_saved',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${agent.name} test ${created ? 'added' : 'changed'}`,
          payload: { caseId: id, name, created },
        });
        const [row] = await tx
          .select({ updatedAt: agentTestCases.updatedAt })
          .from(agentTestCases)
          .where(eq(agentTestCases.id, id));
        return { id, name, test: parsed.test, updatedAt: row?.updatedAt ?? '' };
      });
    } catch (error) {
      if (nameTaken(error)) {
        throw new ValidationFailed(AGENT_TEST_COPY.nameTaken, [
          { path: 'test.name', message: AGENT_TEST_COPY.nameTaken },
        ]);
      }
      throw error;
    }
  });
}

/**
 * Removes a test for good (D-287); results of earlier runs keep their copy. Needs
 * `agents:write`. Writes `agent.test_removed`.
 */
export async function deleteAgentTest(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  caseId: string,
): Promise<{ id: string }> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  assertCaseId(caseId);
  const { tenant } = actor;
  return span('agent.test_delete', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await readTestAgent(tx, workspaceId, agentId, true);
      const [removed] = await tx
        .delete(agentTestCases)
        .where(
          and(
            eq(agentTestCases.id, caseId),
            eq(agentTestCases.workspaceId, workspaceId),
            eq(agentTestCases.agentId, agentId),
          ),
        )
        .returning({ id: agentTestCases.id, name: agentTestCases.name });
      if (!removed) throw new NotFound(AGENT_TEST_COPY.notFound);
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.test_removed',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agentId },
        summary: `${agent.name} test removed`,
        payload: { caseId: removed.id, name: removed.name },
      });
      return { id: removed.id };
    }),
  );
}

/**
 * The suite's switches (D-290): "Run tests after each change" and "Judge expectations". Needs
 * `agents:write`. Writes `agent.tests_updated` with before and after (nothing when unchanged).
 */
export async function setAgentTestSettings(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: UpdateAgentTestSettingsInput,
): Promise<AgentTestSettings> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(updateAgentTestSettingsSchema, input, 'The settings are not valid.');
  const { tenant } = actor;
  return span('agent.tests_settings', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await readTestAgent(tx, workspaceId, agentId, true);
      const before = await readSettings(tx, workspaceId, agentId);
      const after: AgentTestSettings = {
        runAfterChange: parsed.runAfterChange ?? before.runAfterChange,
        judge: parsed.judge ?? before.judge,
      };
      if (after.runAfterChange === before.runAfterChange && after.judge === before.judge) {
        return before;
      }
      await tx
        .insert(agentTestSuites)
        .values({ agentId, orgId: tenant.orgId, workspaceId, ...after, updatedBy: userOf(tenant) })
        .onConflictDoUpdate({
          target: agentTestSuites.agentId,
          set: { ...after, updatedBy: userOf(tenant) },
        });
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.tests_updated',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agentId },
        summary: `${agent.name} test settings updated`,
        payload: { before, after },
      });
      return after;
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

interface QueueRun {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  agentId: AgentId;
  trigger: AgentTestRunTrigger;
  agentVersion: number | null;
  requestedBy: UserId | null;
  /** One test, or every test of the agent. */
  caseId?: AgentTestCaseId;
  now: Date;
  queue: JobQueue;
}

/** The agent's newest queued or running run that is not stale, if any. */
async function activeRun(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  now: Date,
): Promise<{ id: AgentTestRunId; status: AgentTestRunStatus } | null> {
  const since = new Date(now.getTime() - AGENT_TEST_RUN_STALE_MS).toISOString();
  const [row] = await tx
    .select({ id: agentTestRuns.id, status: agentTestRuns.status })
    .from(agentTestRuns)
    .where(
      and(
        eq(agentTestRuns.workspaceId, workspaceId),
        eq(agentTestRuns.agentId, agentId),
        inArray(agentTestRuns.status, ['queued', 'running']),
        gt(agentTestRuns.updatedAt, since),
      ),
    )
    .orderBy(desc(agentTestRuns.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Inserts the run and a pending result per test (a copy of each test), then sends the job in the
 * same transaction. Null when there is no test to run, or the queue already holds a run of this
 * agent (the rows are removed again).
 */
async function queueRun(tx: Tx, run: QueueRun): Promise<AgentTestRunId | null> {
  const cases = await tx
    .select({
      id: agentTestCases.id,
      name: agentTestCases.name,
      definition: agentTestCases.definition,
    })
    .from(agentTestCases)
    .where(
      and(
        eq(agentTestCases.workspaceId, run.workspaceId),
        eq(agentTestCases.agentId, run.agentId),
        ...(run.caseId ? [eq(agentTestCases.id, run.caseId)] : []),
      ),
    )
    .orderBy(asc(agentTestCases.createdAt), asc(agentTestCases.id));
  if (cases.length === 0) return null;
  const id = newId('atr');
  const owner = { orgId: run.orgId, workspaceId: run.workspaceId, agentId: run.agentId };
  await tx.insert(agentTestRuns).values({
    id,
    ...owner,
    agentVersion: run.agentVersion,
    trigger: run.trigger,
    requestedBy: run.requestedBy,
    total: cases.length,
  });
  await tx.insert(agentTestResults).values(
    cases.map((c, position) => ({
      testRunId: id,
      caseId: c.id,
      ...owner,
      position,
      name: c.name,
      definition: c.definition,
    })),
  );
  const job = await run.queue.send(
    tx,
    QUEUE_NAMES.agentTestRun,
    { orgId: run.orgId, workspaceId: run.workspaceId, agentId: run.agentId, testRunId: id },
    { singletonKey: run.agentId },
  );
  if (job === null) {
    await tx.delete(agentTestRuns).where(eq(agentTestRuns.id, id));
    return null;
  }
  return id;
}

/**
 * "Run all", or "Run" on one test (D-290): queues a run of the agent's tests in test mode
 * (D-288). Needs `agents:write`. Refused while a run of this agent is queued or running, and when
 * the agent has no tests. Paused agents can be tested; deleted ones cannot.
 */
export async function runAgentTests(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: RunAgentTestsInput = {},
  deps: AgentTestDeps = {},
): Promise<AgentTestRunView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(runAgentTestsSchema, input, 'The run could not be started.');
  const now = deps.now?.() ?? new Date();
  const { tenant } = actor;
  // D-180: start the producer before holding the agent's row lock.
  if (!deps.queue) await startJobQueue();
  return span('agent.tests_run', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      await readTestAgent(tx, workspaceId, agentId, true);
      if (await activeRun(tx, workspaceId, agentId, now)) {
        throw new Conflict(AGENT_TEST_COPY.alreadyRunning);
      }
      const caseId = parsed.caseId as AgentTestCaseId | undefined;
      const id = await queueRun(tx, {
        orgId: tenant.orgId,
        workspaceId,
        agentId,
        trigger: 'manual',
        agentVersion: null,
        requestedBy: userOf(tenant),
        ...(caseId ? { caseId } : {}),
        now,
        queue: deps.queue ?? jobQueue,
      });
      if (!id) {
        if (caseId) throw new NotFound(AGENT_TEST_COPY.notFound);
        const [any] = await tx
          .select({ id: agentTestCases.id })
          .from(agentTestCases)
          .where(
            and(eq(agentTestCases.workspaceId, workspaceId), eq(agentTestCases.agentId, agentId)),
          )
          .limit(1);
        throw any
          ? new Conflict(AGENT_TEST_COPY.alreadyRunning)
          : new Conflict(AGENT_TEST_COPY.noCases);
      }
      const [row] = await tx.select(runColumns).from(agentTestRuns).where(eq(agentTestRuns.id, id));
      if (!row) throw new NotFound(AGENT_TEST_COPY.runNotFound);
      return runView(row);
    }),
  );
}

/** What changed: the agent, and the version a change created once agent versions exist. */
export interface AgentChange {
  workspaceId: WorkspaceId;
  agentId: AgentId;
  /** The new agent version (lane F); null until versions exist. */
  agentVersion?: number | null;
}

/**
 * D-290: queues a test run after a change to the agent, inside the transaction that made the
 * change (`tx`, opened with withTenant() for `tenant`), when the suite's "Run tests after each
 * change" is on and the agent has tests. Nothing is queued while another run is waiting to start
 * (it will test the latest configuration). Returns the run's ID, or null.
 */
export async function runAgentTestsAfterChange(
  tx: Tx,
  tenant: TenantCtx,
  change: AgentChange,
  deps: AgentTestDeps = {},
): Promise<AgentTestRunId | null> {
  const settings = await readSettings(tx, change.workspaceId, change.agentId);
  if (!settings.runAfterChange) return null;
  const now = deps.now?.() ?? new Date();
  const active = await activeRun(tx, change.workspaceId, change.agentId, now);
  if (active?.status === 'queued') return null;
  return queueRun(tx, {
    orgId: tenant.orgId,
    workspaceId: change.workspaceId,
    agentId: change.agentId,
    trigger: 'change',
    agentVersion: change.agentVersion ?? null,
    requestedBy: userOf(tenant),
    now,
    queue: deps.queue ?? jobQueue,
  });
}
