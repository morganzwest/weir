import { AsyncLocalStorage } from 'node:async_hooks';
import { type Attributes, type Span, trace } from '@opentelemetry/api';

/** Span and log attribute names from CONVENTIONS §12. Only these carry tenant and correlation context. */
export const WEIR_ATTRIBUTES = {
  orgId: 'weir.org_id',
  workspaceId: 'weir.workspace_id',
  correlationId: 'weir.correlation_id',
  runId: 'weir.run_id',
  eventId: 'weir.event_id',
} as const;

export type WeirContextKey = keyof typeof WEIR_ATTRIBUTES;
export type WeirAttributeName = (typeof WEIR_ATTRIBUTES)[WeirContextKey];

/** Identifiers that describe the unit of work. IDs only, never personal data. */
export type WeirContext = { [K in WeirContextKey]?: string | undefined };

const CONTEXT_KEYS = Object.keys(WEIR_ATTRIBUTES) as WeirContextKey[];
const MAX_VALUE_LENGTH = 256;

const storage = new AsyncLocalStorage<Readonly<WeirContext>>();

export const isWeirContextKey = (key: string): key is WeirContextKey =>
  Object.hasOwn(WEIR_ATTRIBUTES, key);

/** Drops unknown keys and empty values and caps value length, so callers cannot smuggle free text in. */
function clean(ctx: WeirContext): WeirContext {
  const out: WeirContext = {};
  for (const key of CONTEXT_KEYS) {
    const value = ctx[key];
    if (typeof value === 'string' && value.length > 0) out[key] = value.slice(0, MAX_VALUE_LENGTH);
  }
  return out;
}

/** Maps a context to `weir.*` attributes, e.g. `{ runId }` to `{ 'weir.run_id': runId }`. */
export function toWeirAttributes(ctx: WeirContext): Attributes {
  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(clean(ctx))) {
    attributes[WEIR_ATTRIBUTES[key as WeirContextKey]] = value;
  }
  return attributes;
}

/** Sets `weir.*` attributes on a span (the active span by default). No-op without a recording span. */
export function setWeirAttributes(
  ctx: WeirContext,
  span: Span | undefined = trace.getActiveSpan(),
): void {
  if (!span) return;
  span.setAttributes(toWeirAttributes(ctx));
}

/** The weir context of the current async scope (empty outside {@link withWeirContext}). */
export function getWeirContext(): Readonly<WeirContext> {
  return storage.getStore() ?? {};
}

/**
 * Runs `fn` with `ctx` merged over the current weir context. Logs written inside carry the
 * merged `weir.*` fields, and the active span (if any) gets the new attributes.
 */
export function withWeirContext<T>(ctx: WeirContext, fn: () => T): T {
  const added = clean(ctx);
  setWeirAttributes(added);
  return storage.run({ ...getWeirContext(), ...added }, fn);
}
