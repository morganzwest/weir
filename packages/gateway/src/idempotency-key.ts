// Which idempotency key an event carries (FR-22 #8, D-06): an explicit client key wins and is
// stored as sent; otherwise the key is derived from the source kind, with the reserved `drv:`
// prefix so it can never collide with a client key. Replays carry none (FR-25, D-08).

import {
  DERIVED_IDEMPOTENCY_KEY_PREFIX as DRV,
  type EventSource,
  ValidationFailed,
} from '@weir/schemas';
import type { IdempotencyBasis } from './types';

const BASIS_FOR_SOURCE: Readonly<Record<string, readonly IdempotencyBasis['kind'][]>> = {
  webhook: ['webhook'],
  channel: ['channel'],
  agent: ['agent'],
  // D-244: a flow emits events and calls flows.
  flow: ['emit', 'call'],
  schedule: ['schedule'],
};

/** Sources whose events cannot be deduplicated without a basis (D-06). */
const REQUIRED = new Set(['webhook', 'agent', 'flow', 'schedule']);

function invalid(message: string): ValidationFailed {
  return new ValidationFailed('The event is not valid.', [{ path: 'idempotencyBasis', message }]);
}

/** `scheduledFor` truncated to its minute, as ISO 8601 UTC (`2026-12-05T10:15Z`). */
function scheduledMinute(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw invalid('Scheduled time must be an ISO 8601 timestamp');
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

export interface KeyInput {
  source: EventSource;
  explicitKey: string | undefined;
  basis: IdempotencyBasis | undefined;
  replay: boolean;
}

/** The key to store and check, or null. Throws ValidationFailed for an inconsistent basis. */
export function resolveIdempotencyKey({
  source,
  explicitKey,
  basis,
  replay,
}: KeyInput): string | null {
  const expected = Object.hasOwn(BASIS_FOR_SOURCE, source.kind)
    ? BASIS_FOR_SOURCE[source.kind]
    : undefined;
  if (basis && !expected?.includes(basis.kind)) {
    throw invalid(`A ${basis.kind} basis does not fit a ${source.kind} source`);
  }
  if (replay) return null;
  if (explicitKey !== undefined) return explicitKey;
  if (!basis) {
    if (REQUIRED.has(source.kind))
      throw invalid(`A ${source.kind} event needs an idempotency basis`);
    return null;
  }
  const sourceId = () => {
    if (!source.id) throw invalid(`A ${source.kind} source needs an ID`);
    return source.id;
  };
  switch (basis.kind) {
    case 'webhook':
      return `${DRV}webhook:${sourceId()}:${basis.bodySha256}`;
    case 'channel':
      // D-130: the source is part of the key, so another source's message can never be
      // taken for a duplicate.
      return basis.clientMessageId === undefined
        ? null
        : `${DRV}channel:${sourceId()}:${basis.conversationId}:${basis.clientMessageId}`;
    case 'agent':
      // D-267: the nth call of one contract in a turn (n > 1) gets its own key; the first keeps
      // the D-06 key, so a retried turn's calls stay duplicates of the first attempt's.
      return `${DRV}agent:${sourceId()}:${basis.triggerEventId}:${basis.contractName}${
        basis.call && basis.call > 1 ? `:${basis.call}` : ''
      }`;
    case 'emit':
      return `${DRV}emit:${basis.runId}:${basis.nodeId}:${basis.attempt}`;
    case 'call':
      // D-244: one call per attempt of the step, and per item of a For each.
      return `${DRV}call:${basis.runId}:${basis.nodeId}:${basis.attempt}${
        basis.item === undefined ? '' : `:${basis.item}`
      }`;
    case 'schedule':
      return `${DRV}schedule:${basis.flowId}:${scheduledMinute(basis.scheduledFor)}`;
  }
}
