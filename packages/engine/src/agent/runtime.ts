// What agent turns (T3.8) and agent steps (T3.9) share (SPEC FR-43, FR-44, FR-48, D-22, D-123,
// D-125): calling a model with the organisation's stored key (or the fake with
// WEIR_MODEL_PROVIDERS=fake), sorting provider failures into retryable and final ones with
// fixed copy, and reading live records for live knowledge sources. The key is handed to the
// adapter only; never logged, returned or put on a span.

import type { OrgId, WorkspaceId } from '@weir/db';
import {
  type CompletionRequest,
  type CompletionResult,
  ceilingCostMicroPence,
  isModelProviderError,
  type ModelAdapterFactory,
  type PriceBook,
  type StreamHandlers,
} from '@weir/providers';
import {
  AGENT_TURN_COPY,
  PROVIDER_LABELS,
  type ProviderId,
  renderTemplateText,
  type WeirEvent,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import { type ConnectorRegistry, createConnectorRegistry } from '../connectors';
import { ProviderKeyError, type ProviderKeyResolver } from '../provider-keys';
import type { Clock } from '../types';
import type { TurnLiveRecord } from './prompt';

/** The provider has no usable key (not connected, and fakes are off). */
class NotConnected extends Error {
  constructor(readonly provider: ProviderId) {
    super(AGENT_TURN_COPY.reasons.notConnected(PROVIDER_LABELS[provider]));
  }
}

/** Whether trying the same call again later can help. */
export function isRetryableModelError(error: unknown): boolean {
  if (isModelProviderError(error)) return error.retryable;
  if (error instanceof ProviderKeyError) return error.retryable;
  return false;
}

/** Fixed copy for a model call that failed (never the provider's own words). */
export function modelFailureReason(error: unknown): string {
  if (error instanceof NotConnected) return error.message;
  if (isModelProviderError(error)) return error.message;
  if (error instanceof ProviderKeyError) return error.message;
  return 'The model could not be called.';
}

export interface ModelCallDeps {
  keys: ProviderKeyResolver;
  adapters: ModelAdapterFactory;
  /** WEIR_MODEL_PROVIDERS=fake (never in production): a provider without a key uses the fake. */
  fakeProviders: boolean;
  prices?: () => Promise<PriceBook>;
}

/**
 * A completion with a cost the budgets can count (D-129). `costMicroPence` is always an integer:
 * the adapter's cost, or, when the adapter could not price the call (`costUnknown`), the usage at
 * the price list's ceiling (zero only when there is no price list at all).
 */
export type ModelCallResult = CompletionResult & { costMicroPence: number; costUnknown: boolean };

/**
 * One completion on `target` with the organisation's key. Throws NotConnected without one. With
 * `stream` (D-272) the answer is streamed and its text handed to `stream.onText` as it is
 * written; an adapter without streaming answers whole, as without it.
 */
export async function callModel(
  target: { provider: ProviderId; model: string },
  request: Omit<CompletionRequest, 'model'>,
  orgId: OrgId,
  deps: ModelCallDeps,
  stream?: StreamHandlers,
): Promise<ModelCallResult> {
  const key = await deps.keys.resolve(orgId, target.provider);
  if (!key && !deps.fakeProviders) throw new NotConnected(target.provider);
  const prices = await deps.prices?.();
  const adapter = deps.adapters(target.provider, {
    apiKey: key?.apiKey ?? 'fake',
    ...(key?.endpoint ? { endpoint: key.endpoint } : {}),
    ...(prices ? { prices } : {}),
  });
  const result =
    stream && adapter.stream
      ? await adapter.stream({ ...request, model: target.model }, stream)
      : await adapter.complete({ ...request, model: target.model });
  const known = result.costMicroPence;
  if (typeof known === 'number' && Number.isFinite(known)) {
    return { ...result, costMicroPence: Math.max(0, Math.round(known)), costUnknown: false };
  }
  const ceiling = prices ? ceilingCostMicroPence(prices, result.usage) : null;
  return { ...result, costMicroPence: ceiling ?? 0, costUnknown: true };
}

/** A knowledge source as the runtime reads it. */
export interface RuntimeSource {
  id: string;
  kind: string;
  config: Record<string, unknown>;
}

export interface LiveRecordContext {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  /** Prefix of the read's idempotency key (`turn:<id>` or the step's key). */
  keyPrefix: string;
  test: boolean;
  signal: AbortSignal;
  /** IDs for the warning log when a read fails (never values). */
  logFields: Record<string, string>;
}

export interface LiveRecordDeps {
  connectors?: ConnectorRegistry;
  clock: Clock;
  logger?: Logger;
}

/**
 * D-22: a read-only `get` on the connector each live source names, the key rendered from the
 * event. Best effort: a source that cannot be read is skipped with a warning.
 */
export async function readLiveRecords(
  sources: readonly RuntimeSource[],
  event: WeirEvent,
  ctx: LiveRecordContext,
  deps: LiveRecordDeps,
): Promise<(TurnLiveRecord & { sourceId: string; key: string })[]> {
  const live = sources.filter((s) => s.kind === 'live');
  if (live.length === 0) return [];
  const registry = deps.connectors ?? createConnectorRegistry();
  const out: (TurnLiveRecord & { sourceId: string; key: string })[] = [];
  for (const source of live) {
    const { connector: connectorId, object, key: template } = source.config;
    if (typeof connectorId !== 'string' || typeof object !== 'string') continue;
    if (typeof template !== 'string') continue;
    const connector = registry[connectorId];
    if (!connector?.objects.includes(object)) continue;
    let key: string;
    try {
      key = renderTemplateText(template, { event }).value.trim();
    } catch {
      continue;
    }
    if (!key) continue;
    try {
      const found = await connector.get({
        tenant: { orgId: ctx.orgId, workspaceId: ctx.workspaceId },
        object,
        key,
        fields: {},
        idempotencyKey: `${ctx.keyPrefix}:live:${source.id}`,
        test: ctx.test,
        now: deps.clock.now(),
        signal: ctx.signal,
      });
      if (!found.found || !found.record) continue;
      const label = `${object.charAt(0).toUpperCase()}${object.slice(1)} record`;
      out.push({ label, record: found.record, sourceId: source.id, key });
    } catch (error) {
      deps.logger?.warn(
        {
          ...ctx.logFields,
          sourceId: source.id,
          code: error instanceof Error ? error.name : 'unknown',
        },
        'agent live record failed',
      );
    }
  }
  return out;
}
