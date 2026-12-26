// The backup warnings of the engine process (NFR-05, ADR 0006 section 7):
// - `backups.check`: a pg-boss cron schedule every 15 minutes (UTC). Reads the status file that
//   `weirctl` writes on a self-hosted server and lets @weir/core decide whether Owners and Admins
//   have to be told something new.
// - `backups.email`: sends one of those emails. A failure throws, so pg-boss retries it.
// Without SMTP_URL and EMAIL_FROM nothing is checked, so people are told once email is set up.
// Without a status file (the hosted stack, development) there is nothing to check.

import {
  type BackupCheckOutcome,
  checkOrgBackups,
  deliverBackupEmail,
  readBackupStatus,
  smtpSenderFromEnv,
  usageRollupTargets,
} from '@weir/core';
import { BACKUPS_CHECK_CRON, type BackupStatus, QUEUE_NAMES } from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface BackupsWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** Defaults to process.env (SMTP_URL, EMAIL_FROM, WEIR_BACKUP_STATUS_FILE). */
  env?: Record<string, string | undefined>;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<{ orgId: string }[]>;
  check?: (orgId: string, status: BackupStatus, now: Date) => Promise<BackupCheckOutcome>;
  email?: (data: unknown) => Promise<'delivered' | 'skipped'>;
}

export type BackupsBoss = Pick<PgBoss, 'work' | 'schedule'>;

/** Schedules `backups.check` and starts both workers. Queues come from QUEUE_DEFINITIONS. */
export async function registerBackupsWorker(
  boss: BackupsBoss,
  deps: BackupsWorkerDeps,
): Promise<void> {
  const env = deps.env ?? process.env;
  const sendEmail = smtpSenderFromEnv(env);
  const email =
    deps.email ?? (sendEmail ? (data: unknown) => deliverBackupEmail(data, sendEmail) : null);

  await boss.schedule(QUEUE_NAMES.backupsCheck, BACKUPS_CHECK_CRON, {}, { tz: 'UTC' });
  await boss.work(QUEUE_NAMES.backupsCheck, { localConcurrency: 1 }, async () => {
    if (!email) return;
    const status = await readBackupStatus(env.WEIR_BACKUP_STATUS_FILE ?? '');
    if (!status) return;
    for (const { orgId } of await (deps.targets ?? usageRollupTargets)()) {
      const outcome = await (deps.check ?? checkOrgBackups)(orgId, status, deps.clock.now());
      if (outcome !== 'unchanged') deps.logger?.info({ orgId, outcome }, 'backup state changed');
    }
  });

  await boss.work(QUEUE_NAMES.backupsEmail, { localConcurrency: 1 }, async (jobs) => {
    for (const job of jobs) {
      const outcome = email ? await email(job.data) : 'skipped';
      deps.logger?.info(
        { queue: QUEUE_NAMES.backupsEmail, jobId: job.id, outcome },
        'backup email',
      );
    }
  });
}
