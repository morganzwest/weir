import { type Meter, metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { type IMetricReader, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { createLogger, type Logger, type LogLevel } from './logger';
import type { RedactOptions } from './redact';
import { withShortAddresses } from './short-addresses';

const METER_NAME = 'weir';
const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 60_000;

export type InitTelemetryOptions = {
  serviceVersion?: string;
  /** Instrumentations (http, fastify, pg, ...). None by default. */
  instrumentations?: NodeSDKConfiguration['instrumentations'];
  /** Replaces the OTLP HTTP trace exporter (tests use an in-memory exporter). */
  spanProcessors?: SpanProcessor[];
  /** Replaces the OTLP HTTP metric reader. Pass `[]` to disable metrics. */
  metricReaders?: IMetricReader[];
  logLevel?: LogLevel;
  redact?: RedactOptions;
};

export type Telemetry = {
  serviceName: string;
  logger: Logger;
  /** Flushes and stops exporters. Call on graceful shutdown. */
  shutdown: () => Promise<void>;
};

let current: Telemetry | undefined;

function metricExportIntervalMs(): number {
  const parsed = Number(process.env.OTEL_METRIC_EXPORT_INTERVAL);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_METRIC_EXPORT_INTERVAL_MS;
}

/**
 * Starts OpenTelemetry for this process: traces and metrics exported over OTLP HTTP to
 * `OTEL_EXPORTER_OTLP_ENDPOINT` (default `http://localhost:4318`), resource `service.name` set to
 * `serviceName`, W3C trace context propagation, and a pino logger with trace context and PII
 * redaction. Call once, as early as possible in the process entry point. Further calls return the
 * first instance. `OTEL_SDK_DISABLED=true` disables export but keeps the logger.
 */
export function initTelemetry(serviceName: string, options: InitTelemetryOptions = {}): Telemetry {
  if (current) {
    if (current.serviceName !== serviceName) {
      current.logger.warn(
        { requested: serviceName },
        'telemetry already initialised; ignoring second service name',
      );
    }
    return current;
  }

  const sdk = new NodeSDK({
    serviceName,
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      ...(options.serviceVersion ? { [ATTR_SERVICE_VERSION]: options.serviceVersion } : {}),
    }),
    ...(options.spanProcessors
      ? { spanProcessors: options.spanProcessors }
      : { traceExporter: withShortAddresses(new OTLPTraceExporter()) }),
    metricReaders: options.metricReaders ?? [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: metricExportIntervalMs(),
      }),
    ],
    // Logs go to stdout as JSON via pino; no OTLP log export.
    logRecordProcessors: [],
    instrumentations: options.instrumentations ?? [],
  });
  sdk.start();

  const logger = createLogger({
    serviceName,
    ...(options.logLevel ? { level: options.logLevel } : {}),
    ...(options.redact ? { redact: options.redact } : {}),
  });

  let stopped: Promise<void> | undefined;
  const telemetry: Telemetry = {
    serviceName,
    logger,
    shutdown: () => {
      stopped ??= sdk.shutdown().finally(() => {
        if (current === telemetry) current = undefined;
      });
      return stopped;
    },
  };
  current = telemetry;
  return telemetry;
}

/** Meter for `weir_*` metrics (CONVENTIONS §12). Returns a no-op meter before initTelemetry. */
export const getMeter = (name: string = METER_NAME): Meter => metrics.getMeter(name);
