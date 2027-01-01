// The integration workers of the engine process (D-218, D-219):
// - `hubspot.poll`: a pg-boss cron schedule every minute. It lists the active HubSpot connections
//   and queues one `hubspot.poll_connection` each (singletonKey = connection ID). The queue is
//   `stately`, so a connection whose 20 s chain is alive keeps its one queued poll; the cron only
//   restarts chains that stopped (a restart, a crash, a connection resumed).
// - `hubspot.poll_connection`: polls one connection through @weir/core and, while it stays active,
//   queues its next poll 20 s later (5 minutes when its webhooks are on: polling is then the
//   fallback, D-238). When the gateway's rate limit stopped the poll, the next one follows as soon
//   as the gateway has room again, but never sooner than 20 s.
// - `hubspot.sync`: reads the one thread or ticket a HubSpot webhook named and publishes what is
//   new, through the poller's code path (D-238). HubSpot's rate limit or an outage throws, so
//   pg-boss retries. The gateway's rate limit queues the job again after the gateway's wait.
// - `notification.teams`: posts one Teams card through @weir/core. A retryable failure throws, so
//   pg-boss retries it with the queue's backoff; a refusal ends the job.
// D-242: polls and syncs renew OAuth access tokens ten minutes before they expire, with the
// HubSpot app from WEIR_HUBSPOT_CLIENT_ID and WEIR_HUBSPOT_CLIENT_SECRET.

import {
  deliverTeamsNotification,
  type HubspotPollResult,
  type HubspotPollTargetRef,
  type HubspotSyncResult,
  hubspotOAuthClientFromEnv,
  hubspotPollTargets,
  pollHubspotConnection,
  secretsVaultFromEnv,
  syncHubspotItem,
  type TeamsDeliveryOutcome,
} from '@weir/core';
import {
  HUBSPOT_POLL_CRON,
  HUBSPOT_POLL_INTERVAL_SECONDS,
  HUBSPOT_WEBHOOK_POLL_INTERVAL_SECONDS,
  hubspotPollConnectionJobSchema,
  hubspotSyncJobSchema,
  hubspotSyncSingletonKey,
  QUEUE_NAMES,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

/** The shortest wait before a rate-limited `hubspot.sync` job runs again. */
const HUBSPOT_SYNC_RETRY_MIN_SECONDS = 10;

export interface IntegrationsWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** The console's public origin for "Open in Weir" on Teams cards (WEIR_CONSOLE_URL). */
  consoleUrl?: string | null;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<HubspotPollTargetRef[]>;
  poll?: (target: HubspotPollTargetRef) => Promise<HubspotPollResult>;
  sync?: (data: unknown) => Promise<HubspotSyncResult>;
  deliver?: (data: unknown) => Promise<TeamsDeliveryOutcome>;
}

export type IntegrationsBoss = Pick<PgBoss, 'work' | 'schedule' | 'send'>;

/** The cron job: one poll per active connection. Returns how many were queued. */
async function fanOutHubspotPolls(
  boss: Pick<PgBoss, 'send'>,
  deps: IntegrationsWorkerDeps,
): Promise<number> {
  const targets = await (deps.targets ?? hubspotPollTargets)();
  let sent = 0;
  for (const target of targets) {
    const id = await boss.send(
      QUEUE_NAMES.hubspotPollConnection,
      { ...target },
      {
        singletonKey: target.connectionId,
      },
    );
    if (id) sent += 1;
  }
  if (sent > 0) {
    deps.logger?.info(
      { queue: QUEUE_NAMES.hubspotPoll, connections: targets.length, sent },
      'hubspot polls queued',
    );
  }
  return sent;
}

/** Schedules `hubspot.poll` and starts the four workers. Queues come from QUEUE_DEFINITIONS. */
export async function registerIntegrationsWorker(
  boss: IntegrationsBoss,
  deps: IntegrationsWorkerDeps,
): Promise<void> {
  // One vault for both services, made on first use (tests replace both services).
  let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;
  const vaultOf = () => {
    vault ??= secretsVaultFromEnv();
    return vault;
  };
  const oauth = hubspotOAuthClientFromEnv();
  const poll =
    deps.poll ??
    ((target: HubspotPollTargetRef) =>
      pollHubspotConnection(target, {
        vault: vaultOf(),
        oauth,
        clock: deps.clock,
        ...(deps.logger ? { logger: deps.logger } : {}),
      }));
  const sync =
    deps.sync ??
    ((data: unknown) =>
      syncHubspotItem(data, {
        vault: vaultOf(),
        oauth,
        clock: deps.clock,
        ...(deps.logger ? { logger: deps.logger } : {}),
      }));
  const deliver =
    deps.deliver ??
    ((data: unknown) =>
      deliverTeamsNotification(data, {
        vault: vaultOf(),
        consoleUrl: deps.consoleUrl ?? null,
        clock: deps.clock,
        ...(deps.logger ? { logger: deps.logger } : {}),
      }));

  await boss.schedule(QUEUE_NAMES.hubspotPoll, HUBSPOT_POLL_CRON, {}, { tz: 'UTC' });

  await boss.work(QUEUE_NAMES.hubspotPoll, { localConcurrency: 1 }, async (jobs) => {
    for (const _job of jobs) await fanOutHubspotPolls(boss, deps);
  });

  await boss.work(QUEUE_NAMES.hubspotPollConnection, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = hubspotPollConnectionJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.hubspotPollConnection, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const target = parsed.data;
      let status: HubspotPollResult['status'] = 'active';
      let webhooks = false;
      let retryAfterSeconds: number | undefined;
      try {
        const result = await poll(target);
        status = result.status;
        webhooks = result.webhooks === true;
        retryAfterSeconds = result.retryAfterSeconds;
        if (result.messages > 0 || result.tickets > 0) {
          deps.logger?.info(
            {
              connectionId: target.connectionId,
              messages: result.messages,
              tickets: result.tickets,
            },
            'hubspot polled',
          );
        }
      } catch (error) {
        // An unexpected failure (database, vault): log it and keep the chain going.
        deps.logger?.error(
          { err: error, connectionId: target.connectionId },
          'hubspot poll failed',
        );
      }
      if (status === 'active') {
        await boss.send(
          QUEUE_NAMES.hubspotPollConnection,
          { ...target },
          {
            singletonKey: target.connectionId,
            startAfter:
              retryAfterSeconds !== undefined
                ? Math.max(HUBSPOT_POLL_INTERVAL_SECONDS, retryAfterSeconds)
                : webhooks
                  ? HUBSPOT_WEBHOOK_POLL_INTERVAL_SECONDS
                  : HUBSPOT_POLL_INTERVAL_SECONDS,
          },
        );
      }
    }
  });

  await boss.work(QUEUE_NAMES.hubspotSync, { localConcurrency: 4 }, async (jobs) => {
    for (const job of jobs) {
      // Throws on HubSpot's rate limit or an outage, so pg-boss retries the job with its backoff.
      const result = await sync(job.data);
      if (result.status === 'rate_limited') {
        // pg-boss cannot fail a job with its own delay, so the same job is queued again.
        const item = hubspotSyncJobSchema.parse(job.data);
        await boss.send(
          QUEUE_NAMES.hubspotSync,
          { ...item },
          {
            singletonKey: hubspotSyncSingletonKey(item),
            startAfter: Math.max(HUBSPOT_SYNC_RETRY_MIN_SECONDS, result.retryAfterSeconds ?? 0),
          },
        );
      }
      if (
        result.messages > 0 ||
        result.tickets > 0 ||
        result.status === 'failed' ||
        result.status === 'rate_limited'
      ) {
        deps.logger?.info(
          {
            queue: QUEUE_NAMES.hubspotSync,
            jobId: job.id,
            status: result.status,
            messages: result.messages,
            tickets: result.tickets,
          },
          'hubspot synced',
        );
      }
    }
  });

  await boss.work(QUEUE_NAMES.notificationTeams, { localConcurrency: 4 }, async (jobs) => {
    for (const job of jobs) {
      const outcome = await deliver(job.data);
      if (outcome !== 'skipped') {
        deps.logger?.info(
          { queue: QUEUE_NAMES.notificationTeams, jobId: job.id, outcome },
          'teams card',
        );
      }
    }
  });
}
