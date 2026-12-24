// The MCP re-sync workers of the engine process (D-302):
// - `mcp.sync`: a pg-boss cron schedule every 30 minutes. It lists the connected MCP connections
//   (mcp_sync_targets(), IDs only) and queues one `mcp.sync_connection` each (singletonKey =
//   connection ID). The queue is `stately`, so a connection has at most one queued and one active
//   re-sync, whether the schedule or a server's `notifications/tools/list_changed` queued it.
// - `mcp.sync_connection`: re-syncs one connection through @weir/core as the system: new tools
//   added disabled, missing ones "No longer listed", changed arguments of enabled tools published as
//   the next contract version. `connection.updated` is written only when something changed.

import {
  type McpSyncResult,
  type McpSyncTargetRef,
  mcpSyncTargets,
  secretsVaultFromEnv,
  syncMcpConnection,
} from '@weir/core';
import {
  MCP_SYNC_CRON,
  type McpSyncConnectionJob,
  mcpSyncConnectionJobSchema,
  QUEUE_NAMES,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface McpSyncWorkerDeps {
  logger?: Logger;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<McpSyncTargetRef[]>;
  sync?: (target: McpSyncConnectionJob) => Promise<McpSyncResult>;
}

export type McpSyncBoss = Pick<PgBoss, 'work' | 'schedule' | 'send'>;

/** The cron job: one re-sync per connected connection. Returns how many were queued. */
async function fanOutMcpSyncs(boss: Pick<PgBoss, 'send'>, deps: McpSyncWorkerDeps) {
  const targets = await (deps.targets ?? mcpSyncTargets)();
  let sent = 0;
  for (const target of targets) {
    const job: McpSyncConnectionJob = {
      orgId: target.orgId,
      workspaceId: target.workspaceId,
      connectionId: target.connectionId,
      trigger: 'schedule',
    };
    const id = await boss.send(QUEUE_NAMES.mcpSyncConnection, job, {
      singletonKey: target.connectionId,
    });
    if (id) sent += 1;
  }
  if (sent > 0) {
    deps.logger?.info(
      { queue: QUEUE_NAMES.mcpSync, connections: targets.length, sent },
      'mcp syncs queued',
    );
  }
  return sent;
}

/** Schedules `mcp.sync` and starts both workers. Queues come from QUEUE_DEFINITIONS. */
export async function registerMcpSyncWorker(
  boss: McpSyncBoss,
  deps: McpSyncWorkerDeps,
): Promise<void> {
  let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;
  const sync =
    deps.sync ??
    ((target: McpSyncConnectionJob) => {
      vault ??= secretsVaultFromEnv();
      return syncMcpConnection(target, { vault });
    });

  await boss.schedule(QUEUE_NAMES.mcpSync, MCP_SYNC_CRON, {}, { tz: 'UTC' });

  await boss.work(QUEUE_NAMES.mcpSync, { localConcurrency: 1 }, async (jobs) => {
    for (const _job of jobs) await fanOutMcpSyncs(boss, deps);
  });

  await boss.work(QUEUE_NAMES.mcpSyncConnection, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = mcpSyncConnectionJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.mcpSyncConnection, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const target = parsed.data;
      try {
        const result = await sync(target);
        if (result.changed) {
          deps.logger?.info(
            { connectionId: target.connectionId, trigger: target.trigger, status: result.status },
            'mcp connection synced',
          );
        }
      } catch (error) {
        // An unexpected failure (database, vault): log it; the next schedule tries again.
        deps.logger?.error(
          { err: error, connectionId: target.connectionId },
          'mcp connection sync failed',
        );
      }
    }
  });
}
