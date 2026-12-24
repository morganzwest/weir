// The ledger entry written for every stored event (FR-23, FR-24, SPEC §6.6, D-80).

import type { CorrelationId, EventId, WorkspaceId } from '@weir/db';
import type { LedgerInput } from '@weir/ledger';
import type { EventCheck, EventSourceKind, WeirEvent } from '@weir/schemas';

const SUMMARY_MAX = 1000;

/** `Hop limit: pass`, `Idempotency: skipped` (prototype ledger payload format). */
export function checkSummary(check: EventCheck): string {
  const verdict = check.ok === null ? 'skipped' : check.ok ? 'pass' : 'fail';
  return `${check.k}: ${verdict}`;
}

/**
 * How a summary names the source: by kind only, never by label. A human source's label is the
 * person's name and a channel's may be a guest's, and summaries are neither hashed nor redacted
 * (D-76, D-95), so the label stays in the actor.
 */
const SOURCE_NOUN: Record<EventSourceKind, string> = {
  agent: 'an agent',
  flow: 'a flow',
  webhook: 'a webhook',
  schedule: 'a schedule',
  human: 'a person',
  api: 'an API key',
  channel: 'a channel',
  mcp: 'an MCP client',
};

function clip(text: string): string {
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`;
}

/** `event.received` for accepted events, `event.blocked` (with the reason) for blocked ones. */
export function eventLedgerEntry(event: WeirEvent): LedgerInput {
  const blocked = event.status === 'blocked';
  const payload: Record<string, unknown> = {
    name: event.name,
    data: event.data,
    hop: event.hop,
    causationId: event.causationId,
    test: event.test,
    checks: event.checks.map(checkSummary),
  };
  if (blocked) payload.reason = event.reason;
  return {
    workspaceId: event.workspaceId as WorkspaceId,
    type: blocked ? 'event.blocked' : 'event.received',
    actor: {
      kind: event.source.kind,
      id: event.source.id ?? event.source.kind,
      label: event.source.label,
    },
    subject: { kind: 'event', id: event.id as EventId },
    correlationId: event.correlationId as CorrelationId,
    summary: clip(
      blocked
        ? `${event.name} blocked: ${event.reason ?? ''}`
        : `${event.name} accepted from ${SOURCE_NOUN[event.source.kind]}`,
    ),
    payload,
  };
}
