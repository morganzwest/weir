// sandbox process entry point: POST /execute runs code steps in isolated-vm (SPEC §7.5), GET /health
// for Docker. No database access and no outbound network except the capability callback (SEC-05).

import { initTelemetry, span } from '@weir/telemetry';
import { createSecretCheck } from './auth';
import { loadConfig } from './config';
import { executeStep } from './execute';
import { close, listen } from './health-server';
import { createLimiter } from './limiter';
import { createSandboxServer } from './server';

// isolated-vm crashes on Node 20+ unless the process was started without the startup snapshot.
const nodeFlags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)];
if (!nodeFlags.includes('--no-node-snapshot')) {
  process.stderr.write('The sandbox must be started with node --no-node-snapshot (SPEC §7.5).\n');
  process.exit(1);
}

const telemetry = initTelemetry('weir-sandbox');
const { logger } = telemetry;
const config = loadConfig();

let shuttingDown = false;
const server = createSandboxServer({
  isHealthy: () => !shuttingDown,
  checkSecret: createSecretCheck(config.secret),
  limiter: createLimiter({ concurrency: config.concurrency, maxQueue: 32, maxWaitMs: 5_000 }),
  execute: (request, callbackHeaders) =>
    executeStep(request, {
      callbackHeaders,
      onCatastrophicError: (message) => {
        // isolated-vm: V8 lost control of an isolate; nothing in this process can be trusted.
        logger.fatal({ reason: message }, 'isolate catastrophic error, aborting');
        process.abort();
      },
    }),
  logger,
});

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  await close(server).catch((error: unknown) => logger.warn({ err: error }, 'close failed'));
  await telemetry.shutdown();
  process.exit(0);
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

// Startup span: shows the service in the trace backend as soon as it boots.
await span('sandbox.start', {}, () => {
  logger.info({ port: config.port, concurrency: config.concurrency }, 'sandbox starting');
});
await listen(server, config.port, config.host);
logger.info({ port: config.port }, 'sandbox listening');
