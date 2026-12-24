// The personal alert workers of the engine process (D-281, D-282):
// - `notification.email`: sends one approval alert email through @weir/core and the SMTP sender
//   (SMTP_URL, EMAIL_FROM). Without SMTP the jobs are dropped with one warning per process.
// - `notification.push`: sends one browser alert (Web Push) to one device through @weir/core,
//   signed with the VAPID keys (WEIR_VAPID_PUBLIC_KEY, WEIR_VAPID_PRIVATE_KEY). Without keys the
//   jobs are dropped.
// A retryable failure throws, so pg-boss retries it with the queue's backoff (QUEUE_DEFINITIONS);
// anything that should no longer be sent is skipped. Addresses and endpoints are never logged.

import {
  type AlertDeliveryOutcome,
  deliverAlertEmail,
  deliverPushAlert,
  secretsVaultFromEnv,
  smtpSenderFromEnv,
  vapidFromEnv,
} from '@weir/core';
import { QUEUE_NAMES } from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface AlertsWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** The console's public origin for links (WEIR_CONSOLE_URL, else BETTER_AUTH_URL). */
  consoleUrl?: string | null;
  /** Defaults to process.env (SMTP_URL, EMAIL_FROM, WEIR_VAPID_*). */
  env?: Record<string, string | undefined>;
  /** Replace the @weir/core services in tests. */
  email?: (data: unknown) => Promise<AlertDeliveryOutcome>;
  push?: (data: unknown) => Promise<AlertDeliveryOutcome>;
}

export type AlertsBoss = Pick<PgBoss, 'work'>;

/** Starts both workers. Queues come from QUEUE_DEFINITIONS (registerRunWorkers creates them). */
export async function registerAlertsWorker(
  boss: AlertsBoss,
  deps: AlertsWorkerDeps,
): Promise<void> {
  const env = deps.env ?? process.env;
  const consoleUrl = deps.consoleUrl ?? null;
  const sendEmail = deps.email ? null : smtpSenderFromEnv(env);
  const vapid = vapidFromEnv(env);
  let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;
  let warnedEmail = false;
  let warnedPush = false;
  const email =
    deps.email ??
    ((data: unknown) =>
      deliverAlertEmail(data, {
        sendEmail,
        consoleUrl,
        clock: deps.clock,
        ...(deps.logger ? { logger: deps.logger } : {}),
      }));
  const push =
    deps.push ??
    ((data: unknown) => {
      vault ??= secretsVaultFromEnv(env);
      return deliverPushAlert(data, {
        vault,
        vapid,
        consoleUrl,
        clock: deps.clock,
        ...(deps.logger ? { logger: deps.logger } : {}),
      });
    });

  await boss.work(QUEUE_NAMES.notificationEmail, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      if (!deps.email && !sendEmail) {
        if (!warnedEmail) {
          deps.logger?.warn(
            { queue: QUEUE_NAMES.notificationEmail },
            'SMTP_URL or EMAIL_FROM is not set; approval alert emails are dropped',
          );
          warnedEmail = true;
        }
        continue;
      }
      const outcome = await email(job.data);
      if (outcome !== 'skipped') {
        deps.logger?.info(
          { queue: QUEUE_NAMES.notificationEmail, jobId: job.id, outcome },
          'alert email',
        );
      }
    }
  });

  await boss.work(QUEUE_NAMES.notificationPush, { localConcurrency: 4 }, async (jobs) => {
    for (const job of jobs) {
      if (!deps.push && !vapid) {
        if (!warnedPush) {
          deps.logger?.warn(
            { queue: QUEUE_NAMES.notificationPush },
            'WEIR_VAPID_PUBLIC_KEY or WEIR_VAPID_PRIVATE_KEY is not set; browser alerts are dropped',
          );
          warnedPush = true;
        }
        continue;
      }
      const outcome = await push(job.data);
      if (outcome !== 'skipped') {
        deps.logger?.info(
          { queue: QUEUE_NAMES.notificationPush, jobId: job.id, outcome },
          'browser alert',
        );
      }
    }
  });
}
