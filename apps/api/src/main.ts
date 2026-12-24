// api process entry point: telemetry first, then the Fastify server, then graceful shutdown.

import { closeDatabase } from '@weir/core';
import { initTelemetry, span } from '@weir/telemetry';
import { loadConfig } from './config';
import { buildServer } from './server';

const telemetry = initTelemetry('weir-api');
const { logger } = telemetry;
const config = loadConfig();

// Startup span: shows the service in the trace backend as soon as it boots. Listening happens
// outside it so request spans start their own traces.
if (!config.sessionAuth) {
  logger.warn(
    'BETTER_AUTH_URL or BETTER_AUTH_SECRET is not set: the live stream accepts API keys only',
  );
}
const app = await span('api.start', {}, () =>
  buildServer({
    logger,
    sessionAuth: config.sessionAuth,
    publicUrl: config.publicUrl,
    consoleUrl: config.consoleUrl,
    version: config.version,
    hubspotClientSecret: config.hubspotClientSecret,
    streamLimits: {
      total: config.streams.total,
      perPrincipal: config.streams.perPrincipal,
    },
  }),
);
await app.listen({ host: config.host, port: config.port });

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const timer = setTimeout(() => {
    logger.error({ timeoutMs: config.shutdownTimeoutMs }, 'shutdown timed out; exiting');
    process.exit(1);
  }, config.shutdownTimeoutMs);
  timer.unref();
  try {
    await app.close();
    await closeDatabase();
    await telemetry.shutdown();
    process.exit(0);
  } catch (error) {
    logger.error({ err: error }, 'shutdown failed');
    process.exit(1);
  }
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));
