// Audit ledger page presentation (T1.9, FR-92..94, prototype gov-pages.md §1, D-92): type badge
// tones, subject links, times in the organisation's zone (NFR-09) and the page's copy. Pure, so
// the client components and unit tests share it.

import type { LedgerBreakReason, LedgerPage, LedgerVerification } from '@weir/schemas';

export type LedgerTypeTone = 'danger' | 'agent' | 'warning' | 'info' | 'secondary';

/**
 * Type badge tone (prototype `ltypeBadge`): danger for blocked events and anything failed or
 * rejected, agent blue for agents, warning for approvals, info for privacy and policy.
 */
export function ledgerTypeTone(type: string): LedgerTypeTone {
  if (type === 'event.blocked' || type.endsWith('.failed') || type.endsWith('.rejected')) {
    return 'danger';
  }
  if (type.startsWith('agent.')) return 'agent';
  if (type.startsWith('approval.')) return 'warning';
  if (type.startsWith('dsar.') || type.startsWith('policy.')) return 'info';
  return 'secondary';
}

/**
 * Where a subject opens in the console, or null when it has no page (D-89: no dead ends):
 * events open the Events sheet, runs, agents, flows and contracts their pages, approvals the
 * inbox sheet, steps their run with the step selected and agent turns the event they answered
 * (both read from the entry's payload), knowledge sources the Knowledge page, voices Agents >
 * Voices (D-230), API keys, webhooks,
 * MCP connections and integrations (HubSpot connections and Teams channels, D-218, D-219) their
 * Developers tab, members, invitations and model providers their
 * Settings tab, spend alerts the Billing and usage tab with the alert selected (D-284). Workspace, ledger, policy, DSAR, organisation and SSO subjects stay plain text.
 */
export function ledgerSubjectHref(
  workspaceBase: string,
  subject: { kind: string; id: string },
  payload?: unknown,
): string | null {
  const id = encodeURIComponent(subject.id);
  switch (subject.kind) {
    case 'event':
      return `${workspaceBase}/events?${new URLSearchParams({ event: subject.id })}`;
    case 'run':
      return `${workspaceBase}/runs/${id}`;
    case 'agent':
      return `${workspaceBase}/agents/${id}`;
    case 'flow':
      return `${workspaceBase}/flows/${id}`;
    case 'contract':
      return `${workspaceBase}/contracts/${id}`;
    case 'approval':
      return `${workspaceBase}/approvals?${new URLSearchParams({ approval: subject.id })}`;
    case 'step': {
      const runId = idOf(payload, 'runId', /^run_[0-9a-z]{26}$/);
      return runId
        ? `${workspaceBase}/runs/${encodeURIComponent(runId)}?${new URLSearchParams({ step: subject.id })}`
        : null;
    }
    case 'turn': {
      const eventId = idOf(payload, 'eventId', /^evt_[0-9a-z]{26}$/);
      return eventId ? `${workspaceBase}/events?${new URLSearchParams({ event: eventId })}` : null;
    }
    case 'knowledge':
      return `${workspaceBase}/knowledge`;
    case 'voice':
      return `${workspaceBase}/agents/voices`;
    case 'key':
      return `${workspaceBase}/developers/api-keys`;
    case 'webhook':
      return `${workspaceBase}/developers/webhooks`;
    case 'mcp_connection':
      return `${workspaceBase}/developers/connections`;
    case 'hubspot_connection':
    case 'stripe_connection':
    case 'aircall_connection':
    case 'notification_target':
      // D-338: Integrations moved to Settings > This workspace.
      return `${workspaceBase}/settings/integrations`;
    case 'member':
    case 'invitation':
      return `${workspaceBase}/settings/members`;
    case 'provider':
      return `${workspaceBase}/settings/providers`;
    // D-307, D-338: decision engines are the second view of Model providers.
    case 'decision_engine':
      return `${workspaceBase}/settings/providers?view=engines`;
    case 'spend_alert':
      return `${workspaceBase}/settings/billing?${new URLSearchParams({ alert: subject.id })}`;
    default:
      return null;
  }
}

/** An ID the entry's payload carries (a step's `runId`, a turn's `eventId`), if well formed. */
function idOf(payload: unknown, key: string, shape: RegExp): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' && shape.test(value) ? value : null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string, kind: 'time' | 'dateTime'): Intl.DateTimeFormat {
  const key = `${timeZone}|${kind}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(
      'en-GB',
      kind === 'time'
        ? { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
        : {
            timeZone,
            day: 'numeric',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
          },
    );
    formatters.set(key, found);
  }
  return found;
}

/** `HH:mm:ss` in the organisation's time zone. */
export function formatLedgerTime(iso: string, timeZone: string): string {
  return formatter(timeZone, 'time').format(new Date(iso));
}

/** `5 Dec 2026, 10:00:00` in the organisation's time zone (prototype `fmtDT`). */
export function formatLedgerDateTime(iso: string, timeZone: string): string {
  const parts = formatter(timeZone, 'dateTime').formatToParts(new Date(iso));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')}:${get('second')}`;
}

const number = new Intl.NumberFormat('en-GB');

/** `1 entry`, `1,204 entries`. */
export function entriesText(n: number): string {
  return `${number.format(n)} ${n === 1 ? 'entry' : 'entries'}`;
}

/** Footer: "{n} entries · page {p} of {total}", or "10,000+ entries" when the count was capped. */
export function ledgerFooterText(page: Pick<LedgerPage, 'total' | 'capped' | 'page' | 'pages'>) {
  if (page.capped || page.page === null || page.pages === null) {
    return `${number.format(Math.min(page.total, 10_000))}+ entries`;
  }
  return `${entriesText(page.total)} · page ${number.format(page.page)} of ${number.format(page.pages)}`;
}

/** The Verify integrity result alert (prototype §1.3). */
export function verifyResultCopy(
  result: LedgerVerification,
  checkedAt: string,
  timeZone: string,
): { tone: 'success' | 'danger'; title: string; detail: string } {
  if (!result.ok) {
    const seq = result.firstBreak?.seq;
    return {
      tone: 'danger',
      title: `${entriesText(result.failures)} failed verification`,
      detail: `First break at #${seq ?? '?'}. Investigate before relying on this range.`,
    };
  }
  return {
    tone: 'success',
    title: `Chain intact: ${entriesText(result.count)} verified`,
    detail:
      result.count === 0
        ? `The ledger is empty. Checked ${formatLedgerTime(checkedAt, timeZone)}.`
        : `Checked ${formatLedgerTime(checkedAt, timeZone)}. Redacted entries verify through their retained digests.`,
  };
}

/** Why an entry failed its per-entry check, in the entry sheet (D-92). */
export const BREAK_REASON_COPY: Record<LedgerBreakReason, string> = {
  seq_gap: 'The entry before it is missing.',
  prev_hash_mismatch: 'Its previous hash does not match the entry before it.',
  payload_hash_mismatch: 'The payload no longer matches its digest.',
  hash_mismatch: 'Recomputing its hash gives a different value.',
  ts_precision: 'Its time was changed below the millisecond.',
};

/** Copy for a break reason the console does not know (a newer server). */
export function breakReasonText(reason: string): string {
  return (BREAK_REASON_COPY as Record<string, string>)[reason] ?? 'A check failed.';
}
