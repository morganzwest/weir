// The Overview dashboard's saved views, time ranges, problem strips, KPI tones and widget order
// (D-312). Pure and client-safe (no @weir/core values), so every rule is unit tested apart from
// the page.

import { formatPence } from '@weir/schemas';

/** Saved views (`?view=`): a fixed preset of widgets each (D-312; customising is later). */
export const OVERVIEW_VIEWS = ['operations', 'finance', 'agents'] as const;
export type OverviewView = (typeof OVERVIEW_VIEWS)[number];

export const OVERVIEW_VIEW_LABELS: Readonly<Record<OverviewView, string>> = {
  operations: 'Operations',
  finance: 'Finance',
  agents: 'Agents',
};

export function parseOverviewView(value: unknown): OverviewView {
  return typeof value === 'string' && (OVERVIEW_VIEWS as readonly string[]).includes(value)
    ? (value as OverviewView)
    : 'operations';
}

/** Time ranges (`?range=`); the same values as `OVERVIEW_RANGES` in @weir/core. */
export const RANGE_OPTIONS = [
  { value: 'today', label: 'Today', unit: 'hourly' },
  { value: '24h', label: 'Last 24 hours', unit: 'hourly' },
  { value: '7d', label: 'Last 7 days', unit: 'daily' },
] as const;
export type RangeValue = (typeof RANGE_OPTIONS)[number]['value'];

export function parseRangeValue(value: unknown): RangeValue {
  return RANGE_OPTIONS.find((o) => o.value === value)?.value ?? 'today';
}

export function rangeLabel(range: RangeValue): string {
  return RANGE_OPTIONS.find((o) => o.value === range)?.label ?? 'Today';
}

/** `Today, hourly`: the description under a range-bound widget title. */
export function rangeCaption(range: RangeValue): string {
  const option = RANGE_OPTIONS.find((o) => o.value === range) ?? RANGE_OPTIONS[0];
  return `${option.label}, ${option.unit}`;
}

const WIDGETS = [
  'hero',
  'flowHealth',
  'recentRuns',
  'agents',
  'budget',
  'guardrails',
  'ledger',
  'traffic',
  'integrations',
  'feed',
  'funnel',
  'jev',
  'heat',
  'knowledge',
] as const;
export type WidgetId = (typeof WIDGETS)[number];

/** The widgets each saved view shows, in the prototype's order. */
export const VIEW_WIDGETS: Readonly<Record<OverviewView, readonly WidgetId[]>> = {
  operations: [
    'hero',
    'flowHealth',
    'recentRuns',
    'agents',
    'budget',
    'guardrails',
    'ledger',
    'traffic',
    'integrations',
    'feed',
    'funnel',
    'jev',
    'heat',
    'knowledge',
  ],
  finance: ['agents', 'budget', 'traffic', 'funnel', 'heat', 'guardrails', 'ledger'],
  agents: ['hero', 'agents', 'budget', 'jev', 'guardrails', 'knowledge', 'feed', 'recentRuns'],
};

/**
 * The view's widgets with those reporting a problem first (D-312), the rest in preset order.
 * `hidden` drops widgets with nothing to show here (Jev before decision agents exist).
 */
export function orderWidgets(
  view: OverviewView,
  problems: ReadonlySet<WidgetId>,
  hidden: ReadonlySet<WidgetId> = new Set(),
): WidgetId[] {
  const shown = VIEW_WIDGETS[view].filter((id) => !hidden.has(id));
  // The hero stays first: it is the page's anchor, and "Needs a person" lives beside it.
  const [first, ...rest] = shown;
  const anchor = first === 'hero' ? ['hero' as const] : [];
  const others = first === 'hero' ? rest : shown;
  return [
    ...anchor,
    ...others.filter((id) => problems.has(id)),
    ...others.filter((id) => !problems.has(id)),
  ];
}

/** Preferred widths on the 12-column grid (prototype pairs: 7 + 5, 4 + 4 + 4, 6 + 6). */
const WIDGET_SPANS: Readonly<Record<Exclude<WidgetId, 'hero'>, number>> = {
  flowHealth: 7,
  recentRuns: 5,
  agents: 7,
  budget: 5,
  guardrails: 4,
  ledger: 4,
  traffic: 4,
  integrations: 4,
  feed: 4,
  funnel: 6,
  jev: 6,
  heat: 6,
  knowledge: 6,
};

/**
 * Widths for widgets in order: each row takes widgets while they fit in 12 columns, and the last
 * one of a row widens to fill it, so reordering (problems first) never leaves holes.
 */
export function packSpans(ids: readonly Exclude<WidgetId, 'hero'>[]): number[] {
  const spans: number[] = [];
  let used = 0;
  for (const id of ids) {
    const span = WIDGET_SPANS[id];
    if (used > 0 && used + span > 12) {
      spans[spans.length - 1] = (spans.at(-1) ?? 0) + 12 - used;
      used = 0;
    }
    spans.push(span);
    used += span;
  }
  if (used > 0 && spans.length > 0) spans[spans.length - 1] = (spans.at(-1) ?? 0) + 12 - used;
  return spans;
}

/** `97.3%`, or `–` with no finished runs. */
export function formatRate(rate: number | null, digits = 1): string {
  if (rate === null || !Number.isFinite(rate)) return '–';
  const pct = rate * 100;
  return `${pct === 100 ? '100' : pct.toFixed(digits)}%`;
}

/** `£3.42` from micro-pence. */
export function formatSpend(microPence: number): string {
  return formatPence(Math.round(microPence / 1_000_000));
}

/** How long something has waited: `under a minute`, `12 min`, `1 h 52 min`, `2 d 3 h`. */
export function formatWait(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} d` : `${days} d ${hours % 24} h`;
}

/** A duration in seconds for the KPI and tables: `8 s`, `1 m 48 s`, `–`. */
export function formatSeconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '–';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} m ${seconds % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`;
}

export type Tone = 'default' | 'danger' | 'warning' | 'approval';

/** D-312: the success-rate target the hero draws and the KPI tints against. */
export const SUCCESS_TARGET = 0.95;

/** Success this hour against the target: danger below it (with finished runs). */
export function successTone(rate: number | null): Tone {
  return rate !== null && rate < SUCCESS_TARGET ? 'danger' : 'default';
}

/** p95 of the latest bucket against the range's: warning at half as slow again or more. */
export function durationTone(latestP95: number | null, rangeP95: number | null): Tone {
  if (latestP95 === null || rangeP95 === null || rangeP95 <= 0) return 'default';
  return latestP95 >= rangeP95 * 1.5 ? 'warning' : 'default';
}

/** Spend against the combined daily budget: warning from 80%, danger at 100%. */
export function spendTone(microPence: number, budgetPence: number): Tone {
  if (budgetPence <= 0) return 'default';
  const share = microPence / 1_000_000 / budgetPence;
  if (share >= 1) return 'danger';
  return share >= 0.8 ? 'warning' : 'default';
}

/** `↑ 14% on the 15 minutes before`; nothing to compare with says so. */
export function changeText(current: number, previous: number, period: string): string {
  if (previous === 0) return current === 0 ? `No change on ${period}` : `New on ${period}`;
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return `No change on ${period}`;
  return `${pct > 0 ? '↑' : '↓'} ${Math.abs(pct)}% on ${period}`;
}

/** `↓ 8 pts on today (97%)`: the hour's success rate against the range's. */
export function successChange(
  hour: number | null,
  range: number | null,
  rangeName: string,
): string {
  if (hour === null) return 'No runs finished this hour';
  if (range === null) return `Of runs finished this hour`;
  const pts = Math.round((hour - range) * 100);
  const base = `${rangeName.toLowerCase()} (${formatRate(range, 0)})`;
  if (pts === 0) return `Level with ${base}`;
  return `${pts > 0 ? '↑' : '↓'} ${Math.abs(pts)} pts on ${base}`;
}

/** SharePoint's fixed failure codes (D-250) as the reason a sync stopped. */
const SYNC_ERROR_COPY: Readonly<Record<string, string>> = {
  auth_failed: 'the sign-in expired or was revoked',
  forbidden: 'access to the library was refused',
  site_not_found: 'the site could not be found',
  library_not_found: 'the library could not be found',
  unavailable: 'SharePoint did not answer',
  too_many_folders: 'too many folders are selected',
};

export function syncErrorText(code: string | null): string {
  return (code && SYNC_ERROR_COPY[code]) || 'the last sync failed';
}

export interface ProblemStrip {
  key: string;
  tone: 'danger' | 'warning' | 'approval';
  /** Bold lead-in. */
  title: string;
  detail: string;
  href: string;
  action: string;
}

export interface ProblemInput {
  base: string;
  now: number;
  flows: readonly {
    id: string;
    name: string;
    status: string;
    finishedHour: number;
    failedHour: number;
    failingStep: { name: string; error: string } | null;
  }[];
  integrations: readonly { id: string; kind: string; name: string; health: string }[];
  knowledge: readonly {
    id: string;
    name: string;
    health: string;
    syncError: string | null;
    lastSyncedAt: string | null;
  }[];
  approvals: { pending: number; oldestAt: string | null };
  handoffs: { open: number; oldestAt: string | null };
}

const INTEGRATION_HREF: Readonly<Record<string, string>> = {
  mcp: '/developers/connections',
  hubspot: '/settings/integrations',
  teams: '/settings/integrations',
  provider: '/settings/providers',
};

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** The strips above the KPIs: failing flows, integrations or sources in error, people waiting. */
export function overviewProblems(input: ProblemInput): ProblemStrip[] {
  const strips: ProblemStrip[] = [];
  const failing = input.flows.filter((f) => f.status === 'failing');
  const [first] = failing;
  if (first) {
    const step = first.failingStep;
    const where = step
      ? ` at ${step.name}${step.error ? `: ${step.error.replace(/\.$/, '')}` : ''}`
      : '';
    const more = failing.length > 1 ? ` ${failing.length - 1} more failing.` : '';
    strips.push({
      key: `flow:${first.id}`,
      tone: 'danger',
      title: `${first.name} failing.`,
      detail: `${first.failedHour} of ${first.finishedHour} runs in the last hour failed${where}.${more}`,
      href: `${input.base}/flows/${encodeURIComponent(first.id)}`,
      action: 'Open flow',
    });
  }
  const broken = [
    ...input.knowledge
      .filter((k) => k.health === 'error')
      .map((k) => ({
        key: `knowledge:${k.id}`,
        title: `${k.name} sync stopped`,
        detail: `${syncErrorText(k.syncError)}.${k.lastSyncedAt ? ` Last good sync ${clock(k.lastSyncedAt)}.` : ''}`,
        href: `${input.base}/knowledge`,
        action: 'Reconnect',
      })),
    ...input.integrations
      .filter((i) => i.health === 'error')
      .map((i) => ({
        key: `integration:${i.id}`,
        title: `${i.name} is in error`,
        detail:
          i.kind === 'provider'
            ? 'agents using this provider cannot answer.'
            : 'steps and agents that use it will fail until it is fixed.',
        href: `${input.base}${INTEGRATION_HREF[i.kind] ?? '/developers/connections'}`,
        action: 'Reconnect',
      })),
  ];
  const [firstBroken] = broken;
  if (firstBroken) {
    const more = broken.length > 1 ? ` ${broken.length - 1} more in error.` : '';
    strips.push({
      ...firstBroken,
      tone: 'warning',
      title: `${firstBroken.title}:`,
      detail: `${firstBroken.detail}${more}`,
    });
  }
  const waiting = input.approvals.pending + input.handoffs.open;
  if (waiting > 0) {
    const oldest = [input.approvals.oldestAt, input.handoffs.oldestAt]
      .filter((v): v is string => v !== null)
      .map((v) => Date.parse(v))
      .sort((a, b) => a - b)[0];
    const parts = [
      input.approvals.pending > 0
        ? `${input.approvals.pending} ${input.approvals.pending === 1 ? 'approval' : 'approvals'}`
        : null,
      input.handoffs.open > 0
        ? `${input.handoffs.open} ${input.handoffs.open === 1 ? 'hand-off' : 'hand-offs'}`
        : null,
    ].filter(Boolean);
    strips.push({
      key: 'people',
      tone: 'approval',
      title: `${waiting} ${waiting === 1 ? 'needs' : 'need'} a person:`,
      detail: `${parts.join(' and ')}.${oldest !== undefined ? ` Oldest has waited ${formatWait(input.now - oldest)}.` : ''}`,
      href: input.approvals.pending > 0 ? `${input.base}/approvals` : `${input.base}/handoffs`,
      action: 'Review',
    });
  }
  return strips;
}

/** Event source kinds as people say them. */
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  agent: 'Agent',
  flow: 'Flow',
  webhook: 'Webhook',
  schedule: 'Schedule',
  human: 'Person',
  api: 'API',
  channel: 'Channel',
  mcp: 'MCP',
};

export const sourceLabel = (kind: string): string => SOURCE_LABELS[kind] ?? kind;

/** A ledger entry type as a short phrase for the live feed (`run.failed` to `Run failed`). */
export function feedTone(type: string): 'danger' | 'warning' | 'agent' | 'default' {
  if (/\.(failed|blocked|breached)$/.test(type)) return 'danger';
  if (/^approval\.(requested|created)$/.test(type) || /\.(waiting|held)$/.test(type)) {
    return 'warning';
  }
  if (type.startsWith('agent.')) return 'agent';
  return 'default';
}

/** Bars of a stacked total, each in percent of `max` (at least 0). */
export function barWidth(value: number, max: number): number {
  if (max <= 0 || value <= 0) return 0;
  return Math.min(100, (value / max) * 100);
}
