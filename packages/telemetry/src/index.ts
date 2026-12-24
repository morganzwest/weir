// OpenTelemetry setup, pino logger with trace context, weir.* attribute helpers and PII redaction.

export { getMeter, type InitTelemetryOptions, initTelemetry, type Telemetry } from './init';
export {
  type CreateLoggerOptions,
  createLogger,
  type Logger,
  type LogLevel,
  traceFields,
} from './logger';
export {
  createRedactor,
  DEFAULT_REDACT_KEYS,
  DEFAULT_REDACT_SUFFIXES,
  REDACTED,
  type RedactOptions,
  type Redactor,
} from './redact';
export { getTracer, type SpanAttrs, type SpanOptions, span } from './span';
export {
  getWeirContext,
  setWeirAttributes,
  toWeirAttributes,
  WEIR_ATTRIBUTES,
  type WeirAttributeName,
  type WeirContext,
  type WeirContextKey,
  withWeirContext,
} from './weir-context';
