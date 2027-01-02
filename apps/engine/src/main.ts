// engine process entry point: telemetry, pg-boss against DATABASE_URL, health endpoint, the
// capability callback server the sandbox calls for weir.fetch (SPEC §7.5, D-108), and a
// graceful shutdown on SIGTERM / SIGINT (finish active jobs, then exit).

import { extname } from 'node:path';
import { closeDatabase } from '@weir/core';
import {
  agentTurnWorkerFromEnv,
  connectionsFromEnv,
  createCapabilityKeys,
  createCapabilityServer,
  createCodeHandler,
  createHandlerRegistry,
  createHttpsTransport,
  EgressConfigError,
  extraEgressCaFromEnv,
  knowledgeWorkerFromEnv,
  privateEgressHostsFromEnv,
  registerAgentTestWorker,
  registerAgentTurnWorker,
  registerHandoffWorker,
  registerKnowledgeWorker,
  registerRunWorkers,
  registerShadowWorker,
  storedConnectionFetcher,
  systemClock,
  systemRandom,
} from '@weir/engine';
import { createDocumentReader } from '@weir/knowledge';
import { initTelemetry } from '@weir/telemetry';
import { PgBoss } from 'pg-boss';
import { registerAlertsWorker } from './alerts-worker';
import { registerBackupsWorker } from './backups-worker';
import { loadConfig } from './config';
import { createEngine } from './engine';
import { close, createHealthServer, listen } from './health-server';
import { registerIntegrationsWorker } from './integrations-worker';
import { registerKnowledgeSyncWorker } from './knowledge-sync-worker';
import { registerMcpSyncWorker } from './mcp-sync-worker';
import { registerRetentionWorker } from './retention-worker';
import { registerScheduleWorker } from './schedule-worker';
import { registerShadowBatchWorker } from './shadow-batch-worker';
import { registerSpendWorker } from './spend-worker';
import { registerUsageWorker } from './usage-worker';

const telemetry = initTelemetry('weir-engine');
const { logger } = telemetry;
const config = loadConfig();

const boss = new PgBoss({
  connectionString: config.databaseUrl,
  application_name: 'weir-engine',
  schema: 'pgboss',
  // weir_app cannot create schemas; infra/postgres/init/00-roles.sql creates `pgboss` for it.
  createSchema: false,
  // Jobs sent with `notify` queues wake idle workers at once instead of at the next poll (NFR-02).
  useListenNotify: true,
});
// Code steps (SPEC §7.5): the sandbox runs them; weir.fetch calls come back to this process
// with a capability token any replica can verify, and go out through the workspace's stored
// connections (D-106, D-108).
const capabilities = createCapabilityKeys(config.capabilitySecret);
// D-110: host names the operator lets steps reach on private networks (empty by default). A
// malformed list stops the engine with a structured log line rather than a bare stack trace.
let privateHosts: ReadonlySet<string>;
let extraCa: string[];
try {
  privateHosts = privateEgressHostsFromEnv();
  extraCa = extraEgressCaFromEnv();
} catch (error) {
  if (!(error instanceof EgressConfigError)) throw error;
  logger.error({ code: 'egress_config_invalid' }, error.message);
  await telemetry.shutdown();
  process.exit(1);
}
if (privateHosts.size > 0) {
  logger.warn(
    { hosts: [...privateHosts] },
    'WEIR_EGRESS_PRIVATE_HOSTS lets steps reach these hosts on private networks',
  );
}
// One egress transport and one set of stored connections (one vault) for http steps and for
// weir.fetch callbacks alike (D-106, D-110).
if (extraCa.length > 0) {
  logger.warn(
    { certificates: extraCa.length },
    'WEIR_EGRESS_EXTRA_CA_FILE adds certificate authorities that steps trust',
  );
}
const egress = createHttpsTransport({ privateHosts, extraCa });
const connections = connectionsFromEnv();
const handlers = createHandlerRegistry(
  {
    code: createCodeHandler({
      sandboxUrl: config.sandboxUrl,
      sandboxSecret: config.sandboxSecret,
      callbackUrl: config.callbackUrl,
      capabilities,
    }),
  },
  { http: { connections, transport: egress } },
);
const callbacks = createCapabilityServer({
  keys: capabilities,
  clock: systemClock,
  connections: storedConnectionFetcher({ connections, transport: egress }),
  logger,
});

// Documents are read in a process of their own (ADR 0011): read-document.js beside the bundle, or
// the source file in development.
const readDocument = createDocumentReader({
  entry: new URL(`./read-document${extname(import.meta.url)}`, import.meta.url),
});

const engine = createEngine({
  boss,
  logger,
  shutdownTimeoutMs: config.shutdownTimeoutMs,
  registerWorkers: async () => {
    await registerRunWorkers(
      boss,
      { clock: systemClock, random: systemRandom, handlers, logger },
      { advanceConcurrency: config.runConcurrency },
    );
    // knowledge.ingest (D-121): its queue was created with the run queues above.
    await registerKnowledgeWorker(boss, {
      ...knowledgeWorkerFromEnv(process.env, systemClock, logger),
      readDocument,
    });
    // agent.turn (T3.8, D-123): conversation turns of subscribed agents.
    await registerAgentTurnWorker(boss, agentTurnWorkerFromEnv(process.env, systemClock, logger));
    // agent.test_run (D-290): agent test runs, with the agent.turn worker's dependencies.
    await registerAgentTestWorker(boss, agentTurnWorkerFromEnv(process.env, systemClock, logger));
    // agent.shadow_run (D-320): Shadow mode replays, with the agent.turn worker's dependencies.
    await registerShadowWorker(boss, agentTurnWorkerFromEnv(process.env, systemClock, logger), {
      concurrency: config.shadowConcurrency,
    });
    // agent.shadow_batch (D-323): a shadow batch's tickets imported and their runs queued.
    await registerShadowBatchWorker(boss, { logger });
    // schedule.tick (ADR 0010): cron every minute publishes the schedule triggers that are due.
    await registerScheduleWorker(boss, { clock: systemClock, logger });
    // retention.sweep (T6.3, D-151): cron 02:30 UTC daily; its queue was created with the others.
    await registerRetentionWorker(boss, { clock: systemClock, logger });
    // usage.rollup (T7.9, D-159): cron 03:15 UTC daily; its queues were created with the others.
    await registerUsageWorker(boss, { clock: systemClock, logger });
    // spend_alerts.check (D-284): cron every five minutes; its queues were created with the others.
    await registerSpendWorker(boss, { clock: systemClock, logger });
    // The console's public address; production's app.env sets BETTER_AUTH_URL for every app.
    const consoleUrl =
      process.env.WEIR_CONSOLE_URL?.trim() || process.env.BETTER_AUTH_URL?.trim() || null;
    // hubspot.poll and notification.teams (D-218, D-219): HubSpot polling and Teams cards.
    await registerIntegrationsWorker(boss, { clock: systemClock, logger, consoleUrl });
    // mcp.sync (D-302): cron every 30 minutes re-syncs the tools of connected MCP connections.
    await registerMcpSyncWorker(boss, { logger });
    // notification.email and notification.push (D-281, D-282): personal approval alerts.
    await registerAlertsWorker(boss, { clock: systemClock, logger, consoleUrl });
    // backups.check and backups.email (ADR 0006): whether the server's own backups still work.
    await registerBackupsWorker(boss, { clock: systemClock, logger });
    // knowledge.sync and knowledge.sync_source (D-250): SharePoint knowledge sources.
    await registerKnowledgeSyncWorker(boss, { clock: systemClock, logger });
    // handoff.deliver (D-276): the guest's line and the HubSpot assignment and comment.
    await registerHandoffWorker(boss, { clock: systemClock, logger, consoleUrl });
  },
  // The advancer reaches Postgres through @weir/db (DATABASE_URL); close its pools last.
  onStopped: closeDatabase,
});
const health = createHealthServer({ service: 'engine', isHealthy: engine.isHealthy });

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  // Hard stop a little after pg-boss's own graceful timeout, in case it hangs.
  const timer = setTimeout(() => {
    logger.error('shutdown timed out; exiting');
    process.exit(1);
  }, config.shutdownTimeoutMs + 5_000);
  timer.unref();
  let exitCode = 0;
  try {
    await engine.stop();
  } catch (error) {
    exitCode = 1;
    logger.error({ err: error }, 'engine stop failed');
  }
  await close(health).catch((error: unknown) => logger.warn({ err: error }, 'health close failed'));
  await close(callbacks).catch((error: unknown) =>
    logger.warn({ err: error }, 'capability callback server close failed'),
  );
  await telemetry.shutdown();
  process.exit(exitCode);
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

await listen(health, config.healthPort, config.healthHost);
logger.info({ port: config.healthPort }, 'engine health endpoint listening');
await listen(callbacks, config.callbackPort, config.callbackHost);
logger.info({ port: config.callbackPort }, 'capability callback endpoint listening');

try {
  await engine.start();
} catch (error) {
  // Once a signal has arrived, shutdown() owns the exit (and its code); a second exit from here
  // would cut its graceful stop short.
  if (!shuttingDown) {
    logger.error({ err: error }, 'engine failed to start');
    await telemetry.shutdown();
    process.exit(1);
  }
}
