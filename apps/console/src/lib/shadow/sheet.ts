// The Shadow sheet (D-320): a full-screen bottom sheet over any workspace page, opened by
// `?shadow=<id>` so it can be linked and shared, showing a handled HubSpot ticket beside what the
// agent would have written. Pure helpers and copy: British English, sentence case, no em dashes.

import type { PlaygroundPassage, ShadowExchangeView, ShadowRunView } from '@weir/core';
import {
  AGENT_DRAFT_COPY,
  type AgentTurnRetrieved,
  formatMicroPence,
  formatShadowDuration,
  SHADOW_VERDICT_LABELS,
  type ShadowResult,
  type ShadowVerdict,
  shadowVerdict,
  teamDelayMs,
} from '@weir/schemas';

/** The query parameter that opens the sheet. */
export const SHADOW_PARAM = 'shadow';

/**
 * The current page's address with the sheet opened on `shadowRunId`, or closed when null. Keeps
 * every other query parameter in its order.
 */
export function shadowHref(pathname: string, search: string, shadowRunId: string | null): string {
  const params = new URLSearchParams(search);
  if (shadowRunId) params.set(SHADOW_PARAM, shadowRunId);
  else params.delete(SHADOW_PARAM);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export interface ShadowTile {
  key: 'same' | 'better' | 'worse' | 'handoff' | 'speed';
  label: string;
  value: string;
  note: string;
}

const first = (exchanges: readonly ShadowExchangeView[], verdict: ShadowVerdict) =>
  exchanges.find((e) => e.result && shadowVerdict(e.result) === verdict)?.result?.why ?? null;

/** The five summary tiles: same, better, worse, would have handed off, first reply speed. */
export function shadowTiles(
  run: Pick<ShadowRunView, 'tally' | 'total' | 'exchanges'>,
): ShadowTile[] {
  const { tally, exchanges } = run;
  const none = 'None this time';
  const opening = exchanges[0];
  const agentMs = opening?.result?.status === 'done' ? opening.result.latencyMs : null;
  const teamMs = opening ? teamDelayMs(opening) : null;
  return [
    {
      key: 'same',
      label: SHADOW_VERDICT_LABELS.same,
      value: `${tally.same} of ${run.total}`,
      note: 'Matching facts and next step',
    },
    {
      key: 'better',
      label: SHADOW_VERDICT_LABELS.better,
      value: String(tally.better),
      note: first(exchanges, 'better') ?? none,
    },
    {
      key: 'worse',
      label: SHADOW_VERDICT_LABELS.worse,
      value: String(tally.worse),
      note: first(exchanges, 'worse') ?? none,
    },
    {
      key: 'handoff',
      label: SHADOW_VERDICT_LABELS.handoff,
      value: tally.firstHandoff === null ? 'No' : `Message ${tally.firstHandoff + 1}`,
      note:
        tally.handoff === 0
          ? 'It answered every message itself'
          : `${tally.handoff} of ${run.total} replies would have handed off`,
    },
    {
      key: 'speed',
      label: 'First reply',
      value: agentMs === null ? 'Not yet' : formatShadowDuration(agentMs),
      note: teamMs === null ? 'Team: no reply' : `Team: ${formatShadowDuration(teamMs)}`,
    },
  ];
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();
const dayFormat = (timeZone: string) => {
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short' });
    dayFormats.set(timeZone, format);
  }
  return format;
};

/** `12 Dec`, `12 to 13 Dec` or `30 Nov to 2 Dec` in the organisation's time zone. */
export function shadowDateRange(from: string | null, to: string | null, timeZone: string): string {
  if (!from) return '';
  const parts = (iso: string) => {
    const p = dayFormat(timeZone).formatToParts(new Date(iso));
    return {
      day: p.find((x) => x.type === 'day')?.value ?? '',
      month: p.find((x) => x.type === 'month')?.value ?? '',
    };
  };
  const a = parts(from);
  const b = parts(to ?? from);
  if (a.day === b.day && a.month === b.month) return `${a.day} ${a.month}`;
  if (a.month === b.month) return `${a.day} to ${b.day} ${b.month}`;
  return `${a.day} ${a.month} to ${b.day} ${b.month}`;
}

/** The line under the title: ticket, guest, who handled it, message count and dates. */
export function shadowSubline(
  run: Pick<
    ShadowRunView,
    'ticketId' | 'threadId' | 'guestName' | 'handledBy' | 'total' | 'firstAt' | 'lastAt'
  >,
  timeZone: string,
): string[] {
  return [
    run.ticketId ? `HubSpot ticket ${run.ticketId}` : `HubSpot conversation ${run.threadId}`,
    run.guestName,
    run.handledBy ? `handled by ${run.handledBy}` : null,
    `${run.total} guest ${run.total === 1 ? 'message' : 'messages'}${
      run.firstAt ? `, ${shadowDateRange(run.firstAt, run.lastAt, timeZone)}` : ''
    }`,
  ].filter((part): part is string => Boolean(part));
}

const whenFormats = new Map<string, Intl.DateTimeFormat>();

/** `Sat 23:28` in the organisation's time zone (the bubbles' times). */
export function shadowWhen(iso: string, timeZone: string): string {
  let format = whenFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    whenFormats.set(timeZone, format);
  }
  const p = format.formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) => p.find((x) => x.type === type)?.value ?? '';
  return `${part('weekday')} ${part('hour')}:${part('minute')}`;
}

/** The verdict chip's tone (status always shows an icon and the word too). */
export const SHADOW_VERDICT_VARIANT = {
  same: 'success',
  better: 'agent',
  worse: 'danger',
  handoff: 'approval',
} as const satisfies Record<ShadowVerdict, string>;

/** D-317: the passages a reply read, as the conversation drawer shows them. */
export function shadowPassages(retrieved: readonly AgentTurnRetrieved[]): PlaygroundPassage[] {
  let n = 0;
  return retrieved.flatMap((r) => {
    if (r.kind !== 'chunk') return [];
    n += 1;
    return [
      {
        n,
        title: r.title,
        score: r.score,
        sourceName: r.sourceName ?? null,
        documentTitle: r.documentTitle ?? null,
        text: r.text ?? null,
        textFrom: r.text ? ('turn' as const) : null,
      },
    ];
  });
}

/** Live records a reply looked up, by reference. */
export function shadowLiveRefs(retrieved: readonly AgentTurnRetrieved[]): string[] {
  return retrieved.flatMap((r) => (r.kind === 'live' ? [r.ref] : []));
}

/** The footer's mono line: `£0.1120 · 4 turns · ledger: agent.shadow_ran`. */
export function shadowFooterMeta(run: Pick<ShadowRunView, 'costMicroPence' | 'tally'>): string {
  const turns = run.tally.done;
  return `${formatMicroPence(run.costMicroPence)} · ${turns} ${turns === 1 ? 'turn' : 'turns'} · ledger: agent.shadow_ran`;
}

/** What the agent's tool choice means here, or null when it only replied. */
export function shadowCallLine(
  result: Pick<ShadowResult, 'call' | 'action' | 'blockedReason'>,
): string | null {
  if (!result.call || result.action === 'handed_off') return null;
  if (result.action === 'blocked') {
    return `Would have called ${result.call.contract}, but the gateway would refuse it: ${result.blockedReason ?? 'not allowed'}`;
  }
  return result.call.ran
    ? `Read ${result.call.contract} (read-only)`
    : `Would have called ${result.call.contract}`;
}

/**
 * Versions for the picker, newest first: the draft when there is one (`v18 (draft)`, D-322),
 * `v17 (live)`, then the earlier ones.
 */
export function shadowVersionOptions(
  current: number | null,
  versions: readonly { version: number }[],
  hasDraft = false,
): { value: string; label: string }[] {
  const saved = versions
    .map((v) => v.version)
    .sort((a, b) => b - a)
    .map((v) => ({ value: String(v), label: v === current ? `v${v} (live)` : `v${v}` }));
  const options = saved.length > 0 ? saved : [{ value: 'live', label: 'Live' }];
  return hasDraft
    ? [
        { value: SHADOW_DRAFT_VALUE, label: AGENT_DRAFT_COPY.versionLabel((current ?? 0) + 1) },
        ...options,
      ]
    : options;
}

/** The picker's value for the draft. */
export const SHADOW_DRAFT_VALUE = 'draft';

/** The picked option as the service input: the draft, an earlier version, or the live one ({}). */
export function shadowVersionChoice(
  value: string,
  current: number | null,
): { draft: true } | { agentVersion: number } | Record<string, never> {
  if (value === SHADOW_DRAFT_VALUE) return { draft: true };
  const chosen = Number(value);
  return Number.isInteger(chosen) && chosen >= 1 && chosen !== current
    ? { agentVersion: chosen }
    : {};
}
