// One Shadow mode run (D-320; the `agent.shadow_run` job). The console imported a HubSpot thread
// and queued the run. This worker:
//
// 1. claims the run (`running`, one more attempt) and loads the agent (or the saved version the
//    run names, D-261, or the draft frozen on the run, D-322), its granted contracts, its
//    knowledge sources and the workspace policy;
// 2. replays each guest message in order through the test entry point of the agent runtime
//    (runAgentTestTurn, D-288: contracts are captured, never published; nothing is sent; only
//    read-only tools run). Reply N sees only the thread up to and including guest message N;
// 3. asks the judge to compare the agent's reply with the team's (a hand-off is always "Would
//    have handed off") and saves each result as soon as it is known, adding its cost to the run
//    (so the agent's budget sees it at once and a retried job writes only the replies left);
// 4. settles the run with its verdict tallies and appends `agent.shadow_ran` (IDs, counts and
//    cost only), in one transaction.
//
// Logs and spans carry IDs, counts and statuses only: never the thread, the replies or the whys.

import {
  type AgentId,
  agentVersions,
  knowledgeSources,
  type OrgId,
  type ShadowRunId,
  shadowRuns,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  type AgentTestCase,
  agentTestCaseInputSchema,
  judgedVerdict,
  readAgentSnapshot,
  readShadowResults,
  readShadowThread,
  SHADOW_COPY,
  SHADOW_LIMITS,
  type ShadowExchange,
  type ShadowResult,
  type ShadowRunJob,
  shadowExchanges,
  shadowLedgerPayload,
  shadowResultSchema,
  shadowTally,
  shadowTestCase,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentFromSnapshot } from './draft';
import { judgeShadowReply } from './shadow-judge';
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
  type TurnSource,
} from './turn-store';

export type ShadowRunDeps = AgentTestTurnDeps;

export interface ShadowRunAttempt {
  /** pg-boss will not retry this job again: settle the run with what it has. */
  lastAttempt: boolean;
  signal: AbortSignal;
}

export type ShadowRunOutcome =
  | { kind: 'missing' }
  | { kind: 'already_settled' }
  | { kind: 'completed'; done: number; errored: number }
  | { kind: 'failed'; reason: string };

const RUNNER_ACTOR = { kind: 'system', id: 'agent-shadow', label: 'Shadow mode' } as const;

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

const ctxOf = (orgId: OrgId, workspaceId: WorkspaceId): TenantCtx => ({
  orgId,
  workspaceIds: [workspaceId],
  actor: RUNNER_ACTOR,
});

/** The run's knowledge sources: these IDs among the workspace's sources that still exist. */
async function sourcesByIds(
  tx: Tx,
  workspaceId: WorkspaceId,
  ids: readonly string[],
): Promise<TurnSource[]> {
  if (ids.length === 0) return [];
  return tx
    .select({
      id: knowledgeSources.id,
      name: knowledgeSources.name,
      kind: knowledgeSources.kind,
      config: knowledgeSources.config,
    })
    .from(knowledgeSources)
    .where(
      and(
        eq(knowledgeSources.workspaceId, workspaceId),
        inArray(knowledgeSources.id, ids as (typeof knowledgeSources.$inferSelect.id)[]),
        isNull(knowledgeSources.deletedAt),
      ),
    );
}

/**
 * D-261: the agent as a saved version configured it. Model settings, prompt and reply style come
 * from the snapshot; its knowledge is the snapshot's sources that still exist. Contracts stay the
 * ones granted now (Shadow never calls them).
 */
async function agentAtVersion(
  tx: Tx,
  agent: LlmTurnAgent,
  workspaceId: WorkspaceId,
  version: number,
): Promise<{ agent: LlmTurnAgent; sources: TurnSource[] } | null> {
  const [row] = await tx
    .select({ snapshot: agentVersions.snapshot })
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, version)));
  const snapshot = row ? readAgentSnapshot(row.snapshot) : null;
  if (snapshot?.kind !== 'llm') return null;
  return {
    agent: agentFromSnapshot(agent, snapshot, version),
    sources: await sourcesByIds(
      tx,
      workspaceId,
      snapshot.knowledge.map((k) => k.id),
    ),
  };
}

/** Saves one result once and adds its usage to the run; false when it was already saved. */
async function saveResult(tx: Tx, runId: ShadowRunId, result: ShadowResult): Promise<boolean> {
  const [row] = await tx
    .select({ results: shadowRuns.results, status: shadowRuns.status })
    .from(shadowRuns)
    .where(eq(shadowRuns.id, runId))
    .for('update');
  if (row?.status !== 'running') return false;
  const results = readShadowResults(row.results);
  if (results.some((r) => r.index === result.index)) return false;
  const next = [...results, shadowResultSchema.parse(result)].sort((a, b) => a.index - b.index);
  await tx
    .update(shadowRuns)
    .set({
      results: next,
      tokensIn: sql`${shadowRuns.tokensIn} + ${result.tokensIn}`,
      tokensOut: sql`${shadowRuns.tokensOut} + ${result.tokensOut}`,
      costMicroPence: sql`${shadowRuns.costMicroPence} + ${result.costMicroPence}`,
    })
    .where(eq(shadowRuns.id, runId));
  return true;
}

/** Settles the run with its tallies and appends `agent.shadow_ran`; null if already settled. */
async function settleRun(
  tx: Tx,
  ctx: TenantCtx,
  input: {
    runId: ShadowRunId;
    workspaceId: WorkspaceId;
    agent: { id: string; name: string };
    status: 'completed' | 'failed';
    reason: string | null;
    endedAt: string;
  },
): Promise<{ done: number; errored: number } | null> {
  const [row] = await tx
    .select()
    .from(shadowRuns)
    .where(and(eq(shadowRuns.id, input.runId), eq(shadowRuns.status, 'running')))
    .for('update');
  if (!row) return null;
  const tally = shadowTally(readShadowResults(row.results));
  await tx
    .update(shadowRuns)
    .set({
      status: input.status,
      reason: input.reason,
      same: tally.same,
      better: tally.better,
      worse: tally.worse,
      handoff: tally.handoff,
      endedAt: input.endedAt,
    })
    .where(eq(shadowRuns.id, input.runId));
  await append(tx, ctx, {
    workspaceId: input.workspaceId,
    type: 'agent.shadow_ran',
    actor: RUNNER_ACTOR,
    subject: { kind: 'agent', id: input.agent.id },
    summary:
      input.status === 'failed'
        ? `${input.agent.name} shadow run could not finish`
        : `${input.agent.name} shadow run: ${tally.done} of ${row.total} replies written`,
    payload: shadowLedgerPayload({
      shadowRunId: input.runId,
      agentVersion: row.agentVersion,
      draft: row.draftSnapshot !== null,
      batchId: row.batchId,
      connectionId: row.connectionId,
      ticketId: row.ticketId,
      threadId: row.threadId,
      status: input.status,
      guestMessages: row.total,
      tally,
      tokensIn: row.tokensIn,
      tokensOut: row.tokensOut,
      costMicroPence: row.costMicroPence,
    }),
  });
  return { done: tally.done, errored: tally.errored };
}

interface Loaded {
  agent: LlmTurnAgent;
  policy: Awaited<ReturnType<typeof readPolicy>>;
  timeZone: string;
  contracts: Awaited<ReturnType<typeof readGrantedContracts>>;
  sources: TurnSource[];
  channel: AgentTestCase['channel'];
}

const errored = (index: number, reason: string): ShadowResult => ({
  index,
  status: 'errored',
  action: null,
  reply: null,
  call: null,
  blockedReason: null,
  verdict: null,
  why: null,
  override: null,
  latencyMs: 0,
  retrieved: [],
  piiMasked: 0,
  provider: null,
  model: null,
  tokensIn: 0,
  tokensOut: 0,
  costMicroPence: 0,
  costUnknown: false,
  reason: cut(reason, 1_000),
});

/** Replays one guest message and judges it (D-320). Exported for tests. */
async function replayExchange(
  exchange: ShadowExchange,
  loaded: Loaded,
  ids: { orgId: OrgId; workspaceId: WorkspaceId; runId: ShadowRunId },
  deps: ShadowRunDeps,
  attempt: ShadowRunAttempt,
): Promise<ShadowResult> {
  const parsed = agentTestCaseInputSchema.safeParse(
    shadowTestCase(exchange, {
      name: `Shadow message ${exchange.index + 1}`,
      timeZone: loaded.timeZone,
      channel: loaded.channel,
    }),
  );
  if (!parsed.success) return errored(exchange.index, SHADOW_COPY.unreadable);
  const turn = await runAgentTestTurn(
    {
      orgId: ids.orgId,
      workspaceId: ids.workspaceId,
      agent: loaded.agent,
      contracts: loaded.contracts,
      sources: loaded.sources,
      policy: loaded.policy,
      timeZone: loaded.timeZone,
      test: parsed.data,
      keyPrefix: `shadow:${ids.runId}:${exchange.index}`,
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
  if (turn.error) {
    return { ...errored(exchange.index, turn.error), ...usage };
  }
  const { observation } = turn;
  const call = observation.call
    ? { contract: cut(observation.call.contract, 200), ran: turn.toolRan }
    : null;
  let judged: 'same' | 'better' | 'worse' | null = null;
  let why: string | null = null;
  if (turn.provider && turn.model && isProvider(turn.provider)) {
    const answer = await judgeShadowReply(
      {
        orgId: ids.orgId,
        target: { provider: turn.provider, model: turn.model },
        exchange,
        observation,
        call,
        masker: turn.masker,
        agentRules: loaded.agent.systemPrompt,
        lastAttempt: attempt.lastAttempt,
        signal: attempt.signal,
      },
      deps,
    );
    judged = answer.answer?.verdict ?? null;
    why = answer.answer?.why || null;
    usage.tokensIn += answer.tokensIn;
    usage.tokensOut += answer.tokensOut;
    usage.costMicroPence += answer.costMicroPence;
    usage.costUnknown = usage.costUnknown || answer.costUnknown;
  }
  return {
    index: exchange.index,
    status: 'done',
    action: observation.action,
    reply: observation.reply === null ? null : cut(observation.reply, SHADOW_LIMITS.replyChars),
    call,
    blockedReason: observation.blockedReason ? cut(observation.blockedReason, 1_000) : null,
    verdict: judgedVerdict(observation.action, judged),
    why: why ? cut(why, SHADOW_LIMITS.whyChars) : null,
    override: null,
    latencyMs: Math.max(0, Math.round(observation.latencyMs)),
    retrieved: turn.retrieved.slice(0, SHADOW_LIMITS.retrieved),
    piiMasked: turn.masker.maskedCount,
    ...usage,
    reason: null,
  };
}

/** Runs (or resumes) one shadow run. Throws only when retrying the job can help. */
export async function runShadowRun(
  job: ShadowRunJob,
  deps: ShadowRunDeps,
  attempt: ShadowRunAttempt,
): Promise<ShadowRunOutcome> {
  const orgId = job.orgId as OrgId;
  const workspaceId = job.workspaceId as WorkspaceId;
  const agentId = job.agentId as AgentId;
  const runId = job.shadowRunId as ShadowRunId;
  const ctx = ctxOf(orgId, workspaceId);
  return span(
    'agent.shadow_run',
    { orgId, workspaceId, 'weir.agent.id': agentId, 'weir.shadow_run.id': runId },
    async (s) => {
      const now = deps.clock.now().toISOString();
      const claimed = await withTenant(ctx, async (tx) => {
        const [run] = await tx
          .update(shadowRuns)
          .set({
            status: 'running',
            attempts: sql`${shadowRuns.attempts} + 1`,
            startedAt: sql`coalesce(${shadowRuns.startedAt}, ${now}::timestamptz)`,
          })
          .where(
            and(
              eq(shadowRuns.id, runId),
              eq(shadowRuns.workspaceId, workspaceId),
              eq(shadowRuns.agentId, agentId),
              inArray(shadowRuns.status, ['queued', 'running']),
            ),
          )
          .returning({
            thread: shadowRuns.thread,
            results: shadowRuns.results,
            agentVersion: shadowRuns.agentVersion,
            draftSnapshot: shadowRuns.draftSnapshot,
            channel: shadowRuns.channel,
          });
        if (!run) {
          const [exists] = await tx
            .select({ id: shadowRuns.id })
            .from(shadowRuns)
            .where(eq(shadowRuns.id, runId));
          return exists ? ('settled' as const) : ('missing' as const);
        }
        const agent = await readAgent(tx, agentId);
        if (!agent || agent.deleted)
          return { kind: 'refused', reason: SHADOW_COPY.agentDeleted } as const;
        if (agent.kind !== 'llm') return { kind: 'refused', reason: SHADOW_COPY.notModel } as const;
        let configured: { agent: LlmTurnAgent; sources: TurnSource[] } = {
          agent,
          sources: await readKnowledgeSources(tx, workspaceId, agentId),
        };
        if (run.draftSnapshot !== null) {
          // D-322: the draft as it was when the run was queued, with the knowledge granted now
          // (a draft never changes knowledge).
          const draft = readAgentSnapshot(run.draftSnapshot);
          if (draft?.kind !== 'llm') {
            return { kind: 'refused', reason: SHADOW_COPY.draftMissing } as const;
          }
          configured = {
            agent: agentFromSnapshot(agent, draft, run.agentVersion),
            sources: configured.sources,
          };
        } else if (run.agentVersion !== null && run.agentVersion !== agent.version) {
          const atVersion = await agentAtVersion(tx, agent, workspaceId, run.agentVersion);
          if (!atVersion) return { kind: 'refused', reason: SHADOW_COPY.versionMissing } as const;
          configured = atVersion;
        }
        const loaded: Loaded = {
          ...configured,
          policy: await readPolicy(tx, workspaceId),
          timeZone: await readOrgTimeZone(tx, orgId),
          contracts: await readGrantedContracts(tx, workspaceId, agentId),
          channel: run.channel,
        };
        return {
          kind: 'loaded',
          loaded,
          exchanges: shadowExchanges(readShadowThread(run.thread)),
          done: new Set(readShadowResults(run.results).map((r) => r.index)),
        } as const;
      });
      if (claimed === 'missing') return { kind: 'missing' };
      if (claimed === 'settled') return { kind: 'already_settled' };
      if (claimed.kind === 'refused') {
        const settled = await withTenant(ctx, (tx) =>
          settleRun(tx, ctx, {
            runId,
            workspaceId,
            agent: { id: agentId, name: 'Agent' },
            status: 'failed',
            reason: claimed.reason,
            endedAt: deps.clock.now().toISOString(),
          }),
        );
        return settled ? { kind: 'failed', reason: claimed.reason } : { kind: 'already_settled' };
      }

      const { loaded } = claimed;
      for (const exchange of claimed.exchanges) {
        if (claimed.done.has(exchange.index)) continue;
        // D-288: replays spend the agent's budget; at the budget a reply is not written.
        const spent = await withTenant(ctx, (tx) =>
          spentToday(tx, { orgId, workspaceId, agentId }, deps.clock.now()),
        );
        const result =
          spent >= loaded.agent.dailyBudgetPence * 1_000_000
            ? errored(exchange.index, SHADOW_COPY.budget)
            : await replayExchange(exchange, loaded, { orgId, workspaceId, runId }, deps, attempt);
        await withTenant(ctx, (tx) => saveResult(tx, runId, result));
      }

      const settled = await withTenant(ctx, (tx) =>
        settleRun(tx, ctx, {
          runId,
          workspaceId,
          agent: loaded.agent,
          status: 'completed',
          reason: null,
          endedAt: deps.clock.now().toISOString(),
        }),
      );
      if (!settled) return { kind: 'already_settled' };
      s.setAttributes({
        'weir.shadow_run.done': settled.done,
        'weir.shadow_run.errored': settled.errored,
      });
      deps.logger?.info({ shadowRunId: runId, agentId, ...settled }, 'shadow run completed');
      return { kind: 'completed', ...settled };
    },
  );
}

/**
 * The last attempt failed with an error nothing handled: settle the run as failed with the
 * replies it has.
 */
export async function failShadowRun(
  job: ShadowRunJob,
  deps: Pick<ShadowRunDeps, 'clock'>,
): Promise<void> {
  const orgId = job.orgId as OrgId;
  const workspaceId = job.workspaceId as WorkspaceId;
  const runId = job.shadowRunId as ShadowRunId;
  const ctx = ctxOf(orgId, workspaceId);
  await withTenant(ctx, async (tx) => {
    const agent = await readAgent(tx, job.agentId as AgentId);
    // A run that never started is claimed first, so settleRun's guard holds.
    await tx
      .update(shadowRuns)
      .set({ status: 'running' })
      .where(and(eq(shadowRuns.id, runId), eq(shadowRuns.status, 'queued')));
    await settleRun(tx, ctx, {
      runId,
      workspaceId,
      agent: agent ?? { id: job.agentId, name: 'Agent' },
      status: 'failed',
      reason: SHADOW_COPY.failed,
      endedAt: deps.clock.now().toISOString(),
    });
  });
}
