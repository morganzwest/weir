// Test harness for engine integration tests: a tenant with a published flow, events published
// through the real gateway and router, a fake job queue that keeps jobs in memory, a fake clock,
// scripted step handlers, and a driver that works due jobs the way pg-boss workers would.

import {
  type ApprovalId,
  type ContractId,
  type FlowId,
  type JobQueue,
  type JobSendOptions,
  newId,
  type OrgId,
  type RunId,
  type StepId,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, insertDefaultPolicy, publish } from '@weir/gateway';
import {
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  type FlowSettings,
  flowDefinitionSchema,
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
  type QueueName,
} from '@weir/schemas';
import type { FakeClock } from '@weir/testing';
import { asc, eq, sql } from 'drizzle-orm';
import { startQueuedRuns } from '../admission';
import { advance, waitTimeoutDue } from '../advance';
import { approvalSlaDue } from '../approvals';
import { timeoutRun } from '../timeout';
import type { EngineDeps, HandlerRegistry, StepOutcome } from '../types';

const { flows, flowTriggers, flowVersions, runs, steps, ledgerEntries } = schema;

export const TRIGGER_EVENT = 'guest.checkout.late_request';

export interface Tenant {
  orgId: OrgId;
  userId: UserId;
  ws: WorkspaceId;
  ctx: TenantCtx;
}

let tenants = 0;

export async function makeTenant(): Promise<Tenant> {
  tenants += 1;
  const orgId = newId('org');
  const userId = newId('usr');
  const ws = newId('ws');
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: [ws],
    userId,
    actor: { kind: 'human', id: userId, label: 'Sam Tester' },
  };
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, ${`Org ${tenants}`}, ${`org-${tenants}-${orgId}`})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
  });
  return { orgId, userId, ws, ctx };
}

export interface NodeSpec {
  id: string;
  name?: string;
  type?:
    | 'code'
    | 'delay'
    | 'approval'
    | 'wait'
    | 'condition'
    | 'record'
    | 'http'
    | 'message'
    | 'agent';
  cfg?: Record<string, unknown>;
}

/** trigger -> nodes[0] -> nodes[1] ... (all through `out`), or `edges` when given. */
export function linearFlow(
  nodes: NodeSpec[],
  settings: Partial<FlowSettings> = {},
  edges?: { from: string; to: string; port: string }[],
): FlowDefinition {
  const all = [
    {
      id: 'trigger',
      type: 'trigger',
      name: 'Trigger',
      x: 0,
      y: 0,
      cfg: { kind: 'event', name: TRIGGER_EVENT },
    },
    ...nodes.map((n, i) => ({
      id: n.id,
      type: n.type ?? 'code',
      name: n.name ?? `Step ${n.id}`,
      x: 0,
      y: (i + 1) * 100,
      cfg: n.cfg ?? { source: 'export default () => ({})' },
    })),
  ];
  const chain =
    edges ??
    all.slice(1).map((n, i) => {
      const from = all[i];
      return {
        from: from?.id ?? 'trigger',
        to: n.id,
        port: from?.type === 'approval' ? 'approved' : 'out',
      };
    });
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger: { kind: 'event', name: TRIGGER_EVENT },
    settings: { ...DEFAULT_FLOW_SETTINGS, ...settings },
    nodes: all,
    edges: chain.map((e) => ({ id: `${e.from}-${e.to}-${e.port}`, ...e })),
  });
}

/** Creates a flow and publishes `def` as version `version` (as T2.2 does). */
export async function publishFlow(
  t: Tenant,
  def: FlowDefinition,
  options: { name?: string; flowId?: FlowId; version?: number } = {},
): Promise<FlowId> {
  const flowId = options.flowId ?? newId('flw');
  const version = options.version ?? 1;
  await withTenant(t.ctx, async (tx) => {
    if (!options.flowId) {
      await tx.insert(flows).values({
        id: flowId,
        orgId: t.orgId,
        workspaceId: t.ws,
        name: options.name ?? 'Late checkout',
        draft: def as unknown as Record<string, unknown>,
        draftHash: 'c'.repeat(64),
      });
    }
    await tx.insert(flowVersions).values({
      flowId,
      version,
      orgId: t.orgId,
      workspaceId: t.ws,
      definition: def as unknown as Record<string, unknown>,
      definitionHash: 'd'.repeat(64),
      note: `Version ${version}`,
    });
    await tx
      .update(flows)
      .set({ status: 'active', currentVersion: version })
      .where(eq(flows.id, flowId));
    await tx.delete(flowTriggers).where(eq(flowTriggers.flowId, flowId));
    await tx.insert(flowTriggers).values({
      flowId,
      orgId: t.orgId,
      workspaceId: t.ws,
      version,
      kind: def.trigger.kind,
      name: def.trigger.name,
      contractId: (def.trigger.contractId ?? null) as ContractId | null,
      cron: def.trigger.cron ?? null,
      filter: def.trigger.filter ?? null,
    });
  });
  return flowId;
}

interface FakeJob {
  id: number;
  queue: QueueName;
  runId: RunId;
  /** The payload as sent (agent.turn jobs carry turn, agent and event IDs). */
  data: Record<string, unknown>;
  startAfter: number;
  singletonKey: string | undefined;
}

/**
 * In-memory stand-in for the pg-boss producer: keeps jobs until the driver works them, and
 * applies the `short` policy (one queued job per singleton key) like pg-boss does.
 */
export class FakeQueue implements JobQueue {
  readonly jobs: FakeJob[] = [];
  readonly sent: FakeJob[] = [];
  #next = 1;

  constructor(private readonly clock: FakeClock) {}

  async send(
    _tx: unknown,
    queue: QueueName,
    data: Record<string, unknown>,
    options: JobSendOptions = {},
  ): Promise<string | null> {
    const policy = QUEUE_DEFINITIONS.find((q) => q.name === queue)?.policy;
    if (
      policy === 'short' &&
      options.singletonKey &&
      this.jobs.some((j) => j.queue === queue && j.singletonKey === options.singletonKey)
    ) {
      return null;
    }
    const job: FakeJob = {
      id: this.#next++,
      queue,
      runId: data.runId as RunId,
      data,
      startAfter: options.startAfter?.getTime() ?? this.clock.nowMs(),
      singletonKey: options.singletonKey,
    };
    this.jobs.push(job);
    this.sent.push(job);
    return String(job.id);
  }

  /** Like pg-boss: a suppressed send moves the queued job earlier, never later (D-114). */
  async schedule(
    tx: unknown,
    queue: QueueName,
    data: Record<string, unknown>,
    options: { singletonKey: string; startAfter?: Date },
  ): Promise<string> {
    const id = await this.send(tx, queue, data, options);
    if (id) return id;
    const pending = this.jobs.find(
      (j) => j.queue === queue && j.singletonKey === options.singletonKey,
    );
    if (!pending) throw new Error('suppressed send without a queued job');
    pending.startAfter = Math.min(
      pending.startAfter,
      options.startAfter?.getTime() ?? this.clock.nowMs(),
    );
    return String(pending.id);
  }

  async cancelQueued(_tx: unknown, queue: QueueName, singletonKey: string): Promise<number> {
    const before = this.jobs.length;
    for (const job of this.jobs.filter((j) => j.queue === queue && j.singletonKey === singletonKey))
      this.jobs.splice(this.jobs.indexOf(job), 1);
    return before - this.jobs.length;
  }

  /** The due job that was sent first, taken off the queue (it is now "active"). */
  takeDue(): FakeJob | undefined {
    const now = this.clock.nowMs();
    const due = this.jobs
      .filter((j) => j.startAfter <= now)
      .sort((a, b) => a.startAfter - b.startAfter || a.id - b.id)[0];
    if (due) this.jobs.splice(this.jobs.indexOf(due), 1);
    return due;
  }

  /** Earliest start time of a queued job, ignoring jobs of `except`. */
  earliest(except?: QueueName): number | undefined {
    return this.jobs
      .filter((j) => j.queue !== except)
      .reduce<number | undefined>(
        (min, j) => (min === undefined || j.startAfter < min ? j.startAfter : min),
        undefined,
      );
  }

  pending(queue: QueueName, runId?: RunId): FakeJob[] {
    return this.jobs.filter((j) => j.queue === queue && (!runId || j.runId === runId));
  }
}

/** Works one job like the pg-boss workers (packages/engine/src/workers.ts). */
async function work(job: FakeJob, deps: EngineDeps): Promise<unknown> {
  if (job.queue === QUEUE_NAMES.runStart) return startQueuedRuns(job.runId, deps);
  if (job.queue === QUEUE_NAMES.runAdvance) return advance(job.runId, deps);
  if (job.queue === QUEUE_NAMES.runTimeout) return timeoutRun(job.runId, deps);
  if (job.queue === QUEUE_NAMES.waitTimeout) {
    return waitTimeoutDue(job.runId, job.data.stepId as StepId, deps);
  }
  if (job.queue === QUEUE_NAMES.approvalSla) {
    return approvalSlaDue(job.data.approvalId as ApprovalId, deps);
  }
  throw new Error(`No worker for ${job.queue}`);
}

/**
 * Works due jobs until none is due. With `untilIdle`, jumps the clock to the next scheduled job
 * whenever nothing is due (delays, retries), until the queue is empty or `maxJobs`. Run deadlines
 * (`run.timeout` jobs) are only jumped to with `followTimeouts`.
 */
export async function drain(
  queue: FakeQueue,
  clock: FakeClock,
  deps: EngineDeps,
  options: { untilIdle?: boolean; maxJobs?: number; until?: number; followTimeouts?: boolean } = {},
): Promise<{ queue: QueueName; runId: RunId; result: unknown }[]> {
  const done: { queue: QueueName; runId: RunId; result: unknown }[] = [];
  const max = options.maxJobs ?? 500;
  while (done.length < max) {
    const job = queue.takeDue();
    if (job) {
      done.push({ queue: job.queue, runId: job.runId, result: await work(job, deps) });
      continue;
    }
    if (!options.untilIdle) break;
    const next = queue.earliest(options.followTimeouts ? undefined : QUEUE_NAMES.runTimeout);
    if (next === undefined) break;
    if (options.until !== undefined && next > options.until) break;
    clock.set(next);
  }
  return done;
}

/** One scripted behaviour per node: called with the attempt; returns the outcome. */
export type Script = (attempt: number, key: string) => StepOutcome | Promise<StepOutcome>;

export interface Recorder {
  registry: HandlerRegistry;
  /** Every handler call: node ID, attempt and idempotency key, in order. */
  calls: { nodeId: string; attempt: number; key: string }[];
  /** Template context each call saw, by node ID (last call wins). */
  seen: Record<string, { steps: Readonly<Record<string, unknown>>; eventData: unknown }>;
}

/** A `code` handler that follows `scripts` per node ID (default: completes with `{ node }`). */
export function scriptedHandlers(scripts: Record<string, Script> = {}): Recorder {
  const calls: Recorder['calls'] = [];
  const seen: Recorder['seen'] = {};
  const registry: HandlerRegistry = {
    code: {
      run: async (node, run, deps) => {
        calls.push({ nodeId: node.id, attempt: deps.attempt, key: deps.idempotencyKey });
        seen[node.id] = { steps: run.steps, eventData: run.event.data };
        const script = scripts[node.id];
        if (script) return script(deps.attempt, deps.idempotencyKey);
        return { kind: 'completed', output: { node: node.id } };
      },
    },
  };
  return { registry, calls, seen };
}

/** Publishes the trigger event through the real gateway with the engine's fake queue. */
export async function trigger(
  t: Tenant,
  clock: FakeClock,
  queue: FakeQueue,
  data: Record<string, unknown> = { reservationId: 'AA-26001' },
): Promise<RunId[]> {
  const result = await publish(
    t.ctx,
    {
      workspaceId: t.ws,
      name: TRIGGER_EVENT,
      data,
      source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      principal: { kind: 'session', userId: t.userId },
    },
    { clock, router: createFlowRouter({ queue }) },
  );
  if (!result.accepted) throw new Error(`Event blocked: ${result.event.reason}`);
  return result.routed.runIds as RunId[];
}

export async function runOf(t: Tenant, runId: RunId) {
  const [row] = await withTenant(t.ctx, (tx) => tx.select().from(runs).where(eq(runs.id, runId)));
  if (!row) throw new Error('run not found');
  return row;
}

export async function stepsOf(t: Tenant, runId: RunId) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select()
      .from(steps)
      .where(eq(steps.runId, runId))
      .orderBy(asc(steps.startedAt), asc(steps.id)),
  );
}

/** Ledger entry types written about a run and its steps, in chain order. */
export async function ledgerOf(t: Tenant, runId: RunId) {
  const rows = await withTenant(t.ctx, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        subject: ledgerEntries.subject,
        payload: ledgerEntries.payload,
        actor: ledgerEntries.actor,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, t.ws))
      .orderBy(asc(ledgerEntries.seq)),
  );
  const stepIds = new Set((await stepsOf(t, runId)).map((s) => s.id as string));
  return rows.filter(
    (r) =>
      (r.subject.kind === 'run' && r.subject.id === runId) ||
      (r.subject.kind === 'step' && stepIds.has(r.subject.id)),
  );
}
