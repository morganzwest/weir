/**
 * Emits one test span (with a child span and a log line) to OTEL_EXPORTER_OTLP_ENDPOINT
 * (default http://localhost:4318) and, with --verify, polls Jaeger's HTTP query API until the
 * service and the trace show up.
 *
 *   pnpm --filter @weir/telemetry smoke            # emit only
 *   pnpm --filter @weir/telemetry smoke --verify   # emit, then check Jaeger
 *
 * Env: OTEL_SERVICE_NAME (default weir-telemetry-smoke), JAEGER_QUERY_URL (default
 * http://localhost:16686), SMOKE_VERIFY_TIMEOUT_MS (default 30000).
 */
import { initTelemetry, span } from '../src/index';

const serviceName = process.env.OTEL_SERVICE_NAME ?? 'weir-telemetry-smoke';
const jaegerUrl = (process.env.JAEGER_QUERY_URL ?? 'http://localhost:16686').replace(/\/$/, '');
const verify = process.argv.includes('--verify');
const timeoutMs = Number(process.env.SMOKE_VERIFY_TIMEOUT_MS ?? 30_000);

const telemetry = initTelemetry(serviceName, { metricReaders: [] });
const { logger } = telemetry;

const traceId = await span(
  'telemetry.smoke',
  { correlationId: 'cor_smoke', 'smoke.check': 'otlp' },
  async (root) => {
    await span('telemetry.smoke.child', { runId: 'run_smoke' }, () => {
      logger.info({ email: 'redact-me@example.com' }, 'smoke span emitted');
    });
    return root.spanContext().traceId;
  },
);

await telemetry.shutdown();
logger.info(
  {
    trace_id: traceId,
    endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318',
  },
  'smoke span exported',
);

/**
 * True when Jaeger lists the service and returns the trace. Jaeger v2.23 serves only the api_v3
 * query API (`/api/v3/services`, `/api/v3/traces/{id}`); older releases serve `/api/services`
 * and `/api/traces/{id}`. Both are tried.
 */
async function foundInJaeger(): Promise<boolean> {
  const apis = [
    { services: '/api/v3/services', listKey: 'services', trace: '/api/v3/traces/' },
    { services: '/api/services', listKey: 'data', trace: '/api/traces/' },
  ] as const;
  for (const api of apis) {
    const response = await fetch(`${jaegerUrl}${api.services}`);
    if (!response.ok) continue;
    const body = (await response.json()) as Record<string, unknown>;
    const services = body[api.listKey];
    if (!Array.isArray(services) || !services.includes(serviceName)) continue;
    if ((await fetch(`${jaegerUrl}${api.trace}${traceId}`)).ok) return true;
  }
  return false;
}

if (verify) {
  const deadline = Date.now() + timeoutMs;
  let found = false;
  let lastError = '';
  while (!found && Date.now() < deadline) {
    try {
      found = await foundInJaeger();
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (!found) await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (!found) {
    logger.error({ jaegerUrl, trace_id: traceId, lastError }, 'smoke trace not found in Jaeger');
    process.exit(1);
  }
  logger.info({ jaegerUrl, serviceName, trace_id: traceId }, 'smoke trace found in Jaeger');
}
