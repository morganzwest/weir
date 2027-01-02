// One-off command (ADR 0006 section 6): cancels the work that was unfinished in a restored backup, so
// that none of it runs a second time, and starts flow schedules from now, so that a time which ran after
// the backup was made does not run again (ADR 0010). `weirctl restore` runs it in the engine's image, after the
// migrations and before the engine starts; docs/runbooks/restore.md has the command for the hosted
// stack. The engine must not be running. It is safe to run again after an error.
//
// Regular jobs (retention, polling, usage) and agent tests and shadow runs, which change nothing
// outside Weir, are left alone. Prints counts only.

import {
  cancelUnfinishedRuns,
  clearQueue,
  closeDatabase,
  restartSchedulesAfterRestore,
  retentionSweepTargets,
} from '@weir/core';
import { cancelUnfinishedTurns, skipPendingDeliveries, systemClock } from '@weir/engine';
import { QUEUE_NAMES } from '@weir/schemas';

/** Alerts that were about to be sent when the backup was made. The job is all there is of them. */
const ALERT_QUEUES = [
  QUEUE_NAMES.notificationEmail,
  QUEUE_NAMES.notificationPush,
  QUEUE_NAMES.notificationTeams,
];

const cancelled = { runs: 0, agentTurns: 0, handoffMessages: 0 };
try {
  for (const queue of ALERT_QUEUES) await clearQueue(queue);
  for (const workspace of await retentionSweepTargets()) {
    cancelled.agentTurns += await cancelUnfinishedTurns(workspace, systemClock);
    cancelled.runs += await cancelUnfinishedRuns(workspace, { now: () => systemClock.now() });
    cancelled.handoffMessages += await skipPendingDeliveries(workspace, systemClock);
    await restartSchedulesAfterRestore(workspace);
  }
  process.stdout.write(`${JSON.stringify({ cancelled })}\n`);
} catch (error) {
  // A database error lists the query's values, which can be personal data: only its name and code.
  const { name, cause } = error instanceof Error ? error : new Error('unknown');
  const code = (cause as { code?: unknown } | undefined)?.code;
  process.stderr.write(
    `Unfinished work could not be cancelled (${name}${typeof code === 'string' ? `, ${code}` : ''}).\n`,
  );
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
