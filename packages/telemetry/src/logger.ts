import { isSpanContextValid, trace } from '@opentelemetry/api';
import { type DestinationStream, type Logger, type LoggerOptions, pino } from 'pino';
import { createRedactor, type RedactOptions } from './redact';
import { getWeirContext, toWeirAttributes } from './weir-context';

export type { Logger } from 'pino';

// CONVENTIONS §12 uses debug|info|warn|error; trace and fatal are accepted so any pino level in
// LOG_LEVEL works.
const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export type CreateLoggerOptions = {
  /** Written as `service` on every line. */
  serviceName: string;
  /** Defaults to `LOG_LEVEL`, then `info`. */
  level?: LogLevel;
  /** Key lists for PII and secret redaction. Defaults to the lists in `redact.ts`. */
  redact?: RedactOptions;
  /** Output stream. Defaults to stdout. */
  destination?: DestinationStream;
};

const isLogLevel = (value: string | undefined): value is LogLevel =>
  (LOG_LEVELS as readonly string[]).includes(value ?? '');

export function resolveLogLevel(value = process.env.LOG_LEVEL): LogLevel {
  const normalised = value?.trim().toLowerCase();
  return isLogLevel(normalised) ? normalised : 'info';
}

/** `trace_id`, `span_id` and `trace_flags` of the active span, or nothing outside a span. */
export function traceFields(): Record<string, string> {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) return {};
  return {
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
    trace_flags: `0${spanContext.traceFlags.toString(16)}`.slice(-2),
  };
}

/**
 * pino JSON logger (CONVENTIONS §12). Every line carries the active trace context and the current
 * `weir.*` context; known PII and secret keys are redacted at any depth in the logged object
 * and in child bindings. Errors are serialised (type, message, stack, cause) before redaction.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const redactor = createRedactor(options.redact);

  const pinoOptions: LoggerOptions = {
    level: options.level ?? resolveLogLevel(),
    base: { service: options.serviceName },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'msg',
    errorKey: 'err',
    // Errors are already serialised (and redacted) by the log formatter below.
    serializers: { err: (value: unknown) => value },
    formatters: {
      level: (label) => ({ level: label }),
      bindings: (bindings) => redactor.redact(bindings),
      log: (object) => redactor.redact(object),
    },
    mixin: () => ({ ...traceFields(), ...toWeirAttributes(getWeirContext()) }),
  };

  const logger = options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);

  // pino does not run the root bindings formatter for child loggers, so redact child bindings
  // here. Children inherit this override through the prototype chain.
  const originalChild = logger.child;
  logger.child = function redactingChild(this: Logger, bindings, childOptions) {
    return originalChild.call(this, redactor.redact(bindings), childOptions);
  } as typeof logger.child;

  return logger;
}
