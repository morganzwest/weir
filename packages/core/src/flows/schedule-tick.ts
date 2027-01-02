// Runs schedule triggers (SPEC §7.3 `schedule.tick`, FR-20, ADR 0010). Every minute the engine
// publishes one `schedule` event for each active flow whose schedule is due. Times that passed
// while nothing ran get one event together, for the latest of them.
//
// `flow_triggers.scheduled_through` is how far a schedule has been dealt with. It moves in the
// transaction that stores the event, so a second engine or a repeated job finds nothing due.

import {
  type FlowId,
  flows,
  flowTriggers,
  type OrgId,
  organisations,
  type ScheduleTarget,
  scheduleTargets,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type GatewayDeps, publish } from '@weir/gateway';
import type { Logger } from '@weir/telemetry';
import { and, eq, inArray, isNull, lt, type SQL, sql } from 'drizzle-orm';
import { latestDueTime } from './schedule-due';

export interface ScheduleTickDeps {
  clock: { now(): Date };
  logger?: Pick<Logger, 'error'> | undefined;
  gateway?: Partial<Omit<GatewayDeps, 'clock' | 'prepare'>>;
  /** Replaces the cross-tenant lookup in tests. */
  targets?: () => Promise<ScheduleTarget[]>;
}

export interface ScheduleTickResult {
  /** Events the gateway accepted. */
  published: number;
  /** Events the gateway refused; they are stored with the reason, like any other. */
  blocked: number;
  /** Flows that could not be read or published. They are still due at the next tick. */
  failed: number;
}

interface DueSchedule {
  flowId: FlowId;
  workspaceId: WorkspaceId;
  flowName: string;
  eventName: string;
  cron: string;
  scheduledFor: Date;
}

/** Another engine published this time, or the flow was paused, deleted or changed meanwhile. */
class NoLongerDue extends Error {
  override name = 'NoLongerDue';
}

const schedulerTenant = (orgId: OrgId, workspaceIds: WorkspaceId[]): TenantCtx => ({
  orgId,
  workspaceIds,
  actor: { kind: 'system', id: 'schedule.tick', label: 'Scheduler' },
});

/**
 * Counts only times from now on for the schedule triggers that match `where`. For changes after
 * which earlier times must not be caught up: a resumed flow, a restored workspace, a new time zone.
 */
export async function restartSchedules(tx: Tx, where: SQL): Promise<void> {
  await tx
    .update(flowTriggers)
    .set({ scheduledThrough: sql`now()` })
    .where(and(eq(flowTriggers.kind, 'schedule'), where));
}

/**
 * After a restore (ADR 0006 section 6): a time between the backup and now may have run before the
 * restore, so the schedules of a workspace start again from now. The engine must be stopped.
 */
export async function restartSchedulesAfterRestore(target: {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}): Promise<void> {
  const { orgId, workspaceId } = target;
  await withTenant(schedulerTenant(orgId, [workspaceId]), (tx) =>
    restartSchedules(tx, eq(flowTriggers.workspaceId, workspaceId)),
  );
}

async function dueSchedules(
  orgId: OrgId,
  targets: readonly ScheduleTarget[],
  now: Date,
): Promise<DueSchedule[]> {
  const workspaceIds = [...new Set(targets.map((target) => target.workspaceId))];
  const rows = await withTenant(schedulerTenant(orgId, workspaceIds), (tx) =>
    tx
      .select({
        flowId: flowTriggers.flowId,
        workspaceId: flowTriggers.workspaceId,
        flowName: flows.name,
        eventName: flowTriggers.name,
        cron: flowTriggers.cron,
        scheduledThrough: flowTriggers.scheduledThrough,
        timeZone: organisations.timeZone,
      })
      .from(flowTriggers)
      .innerJoin(flows, eq(flows.id, flowTriggers.flowId))
      .innerJoin(organisations, eq(organisations.id, flowTriggers.orgId))
      .where(
        and(
          eq(flowTriggers.kind, 'schedule'),
          inArray(
            flowTriggers.flowId,
            targets.map((target) => target.flowId),
          ),
        ),
      ),
  );
  return rows.flatMap(({ cron, scheduledThrough, timeZone, ...row }) => {
    const scheduledFor =
      cron === null ? null : latestDueTime(cron, timeZone, new Date(scheduledThrough), now);
    return cron === null || scheduledFor === null ? [] : [{ ...row, cron, scheduledFor }];
  });
}

/** Moves the flow's schedule on to `due`, or throws {@link NoLongerDue}. */
async function claim(tx: Tx, due: DueSchedule): Promise<void> {
  // The flow before its trigger, as publishing and pausing a flow lock them.
  const [active] = await tx
    .select({ id: flows.id })
    .from(flows)
    .where(and(eq(flows.id, due.flowId), eq(flows.status, 'active'), isNull(flows.deletedAt)))
    .for('share');
  if (!active) throw new NoLongerDue();
  const scheduledThrough = due.scheduledFor.toISOString();
  const moved = await tx
    .update(flowTriggers)
    .set({ scheduledThrough })
    .where(
      and(
        eq(flowTriggers.flowId, due.flowId),
        eq(flowTriggers.cron, due.cron),
        lt(flowTriggers.scheduledThrough, scheduledThrough),
      ),
    )
    .returning({ flowId: flowTriggers.flowId });
  if (moved.length === 0) throw new NoLongerDue();
}

async function publishSchedule(orgId: OrgId, due: DueSchedule, deps: ScheduleTickDeps) {
  const { flowId, workspaceId } = due;
  const scheduledFor = due.scheduledFor.toISOString();
  return publish(
    schedulerTenant(orgId, [workspaceId]),
    {
      workspaceId,
      name: due.eventName,
      data: { firedAt: scheduledFor },
      source: { kind: 'schedule', id: flowId, label: due.flowName },
      principal: { kind: 'internal', service: 'scheduler', id: flowId, workspaceId },
      idempotencyBasis: { kind: 'schedule', flowId, scheduledFor },
    },
    {
      ...deps.gateway,
      clock: deps.clock,
      prepare: async (tx) => {
        await claim(tx, due);
        return undefined;
      },
    },
  );
}

/** Publishes every schedule that is due now. One flow's failure does not stop the others. */
export async function publishDueSchedules(deps: ScheduleTickDeps): Promise<ScheduleTickResult> {
  const now = deps.clock.now();
  const result: ScheduleTickResult = { published: 0, blocked: 0, failed: 0 };
  const failed = (error: unknown, ids: Record<string, string>, count: number) => {
    result.failed += count;
    deps.logger?.error(
      { ...ids, err: error instanceof Error ? { name: error.name } : {} },
      'a schedule could not be run; the next tick tries again',
    );
  };

  const byOrg = new Map<OrgId, ScheduleTarget[]>();
  for (const target of await (deps.targets ?? scheduleTargets)()) {
    byOrg.set(target.orgId, [...(byOrg.get(target.orgId) ?? []), target]);
  }
  for (const [orgId, targets] of byOrg) {
    let due: DueSchedule[];
    try {
      due = await dueSchedules(orgId, targets, now);
    } catch (error) {
      failed(error, { orgId }, targets.length);
      continue;
    }
    for (const schedule of due) {
      try {
        const { accepted } = await publishSchedule(orgId, schedule, deps);
        if (accepted) result.published += 1;
        else result.blocked += 1;
      } catch (error) {
        if (error instanceof NoLongerDue) continue;
        failed(error, { orgId, flowId: schedule.flowId }, 1);
      }
    }
  }
  return result;
}
