// `run.timeout` (SPEC FR-77, §7.3, Appendix A mon#9, D-104): a run still running or waiting when
// its deadline passes fails with "Run timed out after {n} min". Waits, approvals and delays count
// toward the deadline. A job whose deadline was moved later (a manual retry re-arms it) is ignored.

import type { RunId, TenantCtx, Tx } from '@weir/db';
import { flowDefinitionSchema, IN_FLIGHT_RUN_STATUSES, RUN_COPY } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { stopRun } from './lifecycle';
import { lockRun, type RunRow, withRunTenant } from './store';
import type { EngineDeps } from './types';

export type TimeoutResult = 'timed_out' | 'not_due' | 'inactive' | 'not_found';

/** Fails `run` with the timeout error when its deadline has passed. For callers holding the lock. */
export async function timeOutIfDue(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'notifier'>,
): Promise<boolean> {
  if (!(IN_FLIGHT_RUN_STATUSES as readonly string[]).includes(run.status)) return false;
  if (!run.deadlineAt || Date.parse(run.deadlineAt) > deps.clock.now().getTime()) return false;
  const parsed = flowDefinitionSchema.safeParse(run.snapshot);
  const minutes = parsed.success
    ? parsed.data.settings.timeoutMinutes
    : Math.round(
        (Date.parse(run.deadlineAt) - Date.parse(run.startedAt ?? run.deadlineAt)) / 60_000,
      );
  await stopRun(tx, tenant, run, 'failed', RUN_COPY.timedOut(minutes), deps);
  return true;
}

/** Handles a `run.timeout` job. */
export async function timeoutRun(
  runId: RunId,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'notifier'>,
): Promise<TimeoutResult> {
  return span('engine.run.timeout', { runId }, async () => {
    const result = await withRunTenant(runId, async (tx, tenant): Promise<TimeoutResult> => {
      const run = await lockRun(tx, runId, { skipLocked: false });
      if (!run) return 'not_found';
      if (!(IN_FLIGHT_RUN_STATUSES as readonly string[]).includes(run.status)) return 'inactive';
      return (await timeOutIfDue(tx, tenant, run, deps)) ? 'timed_out' : 'not_due';
    });
    return result?.value ?? 'not_found';
  });
}
