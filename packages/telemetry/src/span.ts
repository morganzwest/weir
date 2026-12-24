import {
  type Attributes,
  type AttributeValue,
  type Span,
  type SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import { defaultRedactor, REDACTED } from './redact';
import {
  isWeirContextKey,
  toWeirAttributes,
  type WeirContext,
  withWeirContext,
} from './weir-context';

const TRACER_NAME = '@weir/telemetry';

/**
 * Attributes for {@link span}: weir context keys (`runId`, `workspaceId`, ...) are mapped to
 * `weir.*` names and also scoped onto logs; any other key is set as given (use dotted names).
 */
export type SpanAttrs = WeirContext & { [key: string]: AttributeValue | undefined };

export type SpanOptions = {
  kind?: SpanKind;
  tracer?: Tracer;
};

export const getTracer = (name: string = TRACER_NAME): Tracer => trace.getTracer(name);

/**
 * Splits span attributes into weir context and other attributes. Other attributes whose last
 * name segment is a known personal-data or secret key (`guest.email`, `http.authorization`) are
 * censored, as span attributes must never carry PII (CLAUDE.md golden rule 8).
 */
export function toSpanAttributes(attrs: SpanAttrs): {
  weir: WeirContext;
  attributes: Attributes;
} {
  const weir: WeirContext = {};
  const other: Attributes = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    if (isWeirContextKey(key)) {
      if (typeof value === 'string') weir[key] = value;
      continue;
    }
    const lastSegment = key.slice(key.lastIndexOf('.') + 1);
    other[key] = defaultRedactor.isRedactedKey(lastSegment) ? REDACTED : value;
  }
  return { weir, attributes: { ...other, ...toWeirAttributes(weir) } };
}

/**
 * Runs `fn` inside a new active span. Errors are recorded on the span (status ERROR) and rethrown;
 * the span always ends. Weir context keys in `attrs` also apply to logs written inside `fn`.
 */
export async function span<T>(
  name: string,
  attrs: SpanAttrs,
  fn: (span: Span) => T | Promise<T>,
  options: SpanOptions = {},
): Promise<T> {
  const { weir, attributes } = toSpanAttributes(attrs);
  const tracer = options.tracer ?? getTracer();
  const spanOptions =
    options.kind === undefined ? { attributes } : { attributes, kind: options.kind };

  return tracer.startActiveSpan(name, spanOptions, async (active) => {
    try {
      return await withWeirContext(weir, () => fn(active));
    } catch (error) {
      if (error instanceof Error) {
        active.recordException(error);
        active.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      } else {
        active.setStatus({ code: SpanStatusCode.ERROR });
      }
      throw error;
    } finally {
      active.end();
    }
  });
}
