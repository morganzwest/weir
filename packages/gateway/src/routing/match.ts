// Pure parts of the router (SPEC FR-23, D-13, D-14, D-15, D-103): which triggers an accepted event
// fires, and the business idempotency key of the run it would start.

import type { FlowId } from '@weir/db';
import { sha256Hex } from '@weir/ledger';
import { type FlowSettings, renderTemplateText, type WeirEvent } from '@weir/schemas';

/** The routing index row the router reads (`flow_triggers`, D-101). */
export interface TriggerRow {
  flowId: FlowId;
  kind: 'contract' | 'event' | 'webhook' | 'schedule' | 'flow';
  name: string;
  contractId: string | null;
}

/**
 * True when `event` fires `trigger` (before the D-14 filter):
 * - `event`: same name, any source;
 * - `webhook`: same name, sent by a webhook (D-13);
 * - `contract`: the event's contract when it names one, otherwise the same name (contract events
 *   carry the contract name; D-103);
 * - `schedule`: same name and published by the scheduler for this very flow (D-06, D-103);
 * - `flow`: never by name: only a Run flow or For each call starts it (D-244, D-245).
 */
export function triggerMatches(trigger: TriggerRow, event: WeirEvent): boolean {
  switch (trigger.kind) {
    case 'event':
      return trigger.name === event.name;
    case 'webhook':
      return trigger.name === event.name && event.source.kind === 'webhook';
    case 'contract':
      return event.contractId
        ? trigger.contractId === event.contractId
        : trigger.name === event.name;
    case 'schedule':
      return (
        trigger.name === event.name &&
        event.source.kind === 'schedule' &&
        event.source.id === trigger.flowId
      );
    case 'flow':
      return false;
  }
}

/** The run fields a template may read (D-97 `run` root) when the router evaluates a key. */
export interface RunTemplateFields {
  id: string;
  flowId: string;
  flowVersion: number | null;
  correlationId: string;
  hop: number;
  test: boolean;
  startedAt: string | null;
}

/**
 * D-15 business idempotency key of a run: `sha256_hex` of `settings.idempotency` rendered as text
 * against the trigger event and the new run (D-103). Null, so no duplicate check, when the
 * expression or its result is empty, when any path in it is missing (a partial key would merge
 * unrelated requests), for replays (FR-25) and for test traffic (FR-67).
 */
export function runIdempotencyKey(
  settings: FlowSettings,
  event: WeirEvent,
  run: RunTemplateFields,
): string | null {
  if (settings.idempotency.trim() === '') return null;
  if (event.test || event.meta.replayOf) return null;
  const rendered = renderTemplateText(settings.idempotency, { event, run, steps: {} });
  if (rendered.warnings.length > 0 || rendered.value === '') return null;
  return sha256Hex(rendered.value);
}
