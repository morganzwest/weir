// Pure shaping for the Overview dashboard (D-312): time ranges, flow health, integration health,
// the Jev confidence histogram and the guardrail tallies. Kept apart from the SQL so every rule
// the dashboard shows (what counts as failing, what is an error, which bin a confidence falls in)
// is unit tested.

/** The dashboard's time ranges (`?range=`): hourly buckets for a day, daily ones for a week. */
export const OVERVIEW_RANGES = ['today', '24h', '7d'] as const;
export type OverviewRange = (typeof OVERVIEW_RANGES)[number];

export const OVERVIEW_RANGE_LABELS: Readonly<Record<OverviewRange, string>> = {
  today: 'Today',
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
};

/** Any value, read as a range; unknown values fall back to today. */
export function parseOverviewRange(value: unknown): OverviewRange {
  return typeof value === 'string' && (OVERVIEW_RANGES as readonly string[]).includes(value)
    ? (value as OverviewRange)
    : 'today';
}

/** D-312: the success-rate target the hero draws and the KPI tints against. */
export const SUCCESS_TARGET = 0.95;

/** Below this one-hour success rate, with at least one failure, a flow is failing. */
export const FLOW_FAILING_RATE = 0.8;

export type FlowHealthStatus = 'failing' | 'waiting' | 'healthy' | 'idle';

export interface FlowHealthCounts {
  /** Non-test runs created in the range. */
  runs: number;
  succeeded: number;
  failed: number;
  /** Runs waiting now (on a person or an event). */
  waiting: number;
  /** Runs that finished in the last hour (cancelled excluded) and of those, failed. */
  finishedHour: number;
  failedHour: number;
}

/**
 * Failing: at least one failure in the last hour and under FLOW_FAILING_RATE success then.
 * Waiting: runs waiting now. Idle: no runs in the range. Otherwise healthy.
 */
export function flowHealthStatus(counts: FlowHealthCounts): FlowHealthStatus {
  if (counts.failedHour > 0 && counts.finishedHour > 0) {
    const rate = (counts.finishedHour - counts.failedHour) / counts.finishedHour;
    if (rate < FLOW_FAILING_RATE) return 'failing';
  }
  if (counts.waiting > 0) return 'waiting';
  if (counts.runs === 0) return 'idle';
  return 'healthy';
}

const FLOW_STATUS_ORDER: Readonly<Record<FlowHealthStatus, number>> = {
  failing: 0,
  waiting: 1,
  healthy: 2,
  idle: 3,
};

/** Problems first, then by runs (busiest first), then by name. */
export function sortFlowHealth<
  T extends { status: FlowHealthStatus; runs: number; name: string; id: string },
>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      FLOW_STATUS_ORDER[a.status] - FLOW_STATUS_ORDER[b.status] ||
      b.runs - a.runs ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

/** Success share of finished runs (D-69: completed or rejected; cancelled excluded), or null. */
export function successShare(succeeded: number, failed: number): number | null {
  const finished = succeeded + failed;
  return finished === 0 ? null : succeeded / finished;
}

export type IntegrationKind = 'mcp' | 'hubspot' | 'teams' | 'provider';
export type IntegrationHealth = 'error' | 'degraded' | 'ok' | 'paused' | 'untested';

/** One stored connection status, read as the health the dashboard shows. */
export function integrationHealth(kind: IntegrationKind, status: string): IntegrationHealth {
  if (status === 'failed') return 'error';
  if (status === 'paused') return 'paused';
  if (status === 'untested') return 'untested';
  if (kind === 'provider') return status === 'connected' ? 'ok' : 'error';
  if (status === 'connected' || status === 'active') return 'ok';
  return 'degraded';
}

const HEALTH_ORDER: Readonly<Record<IntegrationHealth, number>> = {
  error: 0,
  degraded: 1,
  untested: 2,
  paused: 3,
  ok: 4,
};

/** Problems first, then by name. */
export function sortIntegrations<T extends { health: IntegrationHealth; name: string }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort(
    (a, b) => HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || a.name.localeCompare(b.name),
  );
}

export type KnowledgeHealth = 'error' | 'syncing' | 'ok';

/** A knowledge source's status and, for SharePoint, its sync status, as one health. */
export function knowledgeHealth(status: string, syncStatus: string | null): KnowledgeHealth {
  if (status === 'failed' || syncStatus === 'failed') return 'error';
  if (status === 'indexing' || syncStatus === 'syncing') return 'syncing';
  return 'ok';
}

/** Confidence bins: 50% to 100% in steps of 5 (10 bins); lower confidences land in the first. */
export const CONFIDENCE_BINS = 10;
const BIN_FROM = 0.5;
const BIN_WIDTH = 0.05;

/** Counts per bin of `values` (0 to 1); values outside 0 to 1 or not finite are ignored. */
export function confidenceHistogram(values: readonly number[]): number[] {
  const bins = new Array<number>(CONFIDENCE_BINS).fill(0);
  for (const value of values) {
    if (!Number.isFinite(value) || value < 0 || value > 1) continue;
    const index = Math.min(
      CONFIDENCE_BINS - 1,
      Math.max(0, Math.floor((value - BIN_FROM) / BIN_WIDTH + 1e-9)),
    );
    bins[index] = (bins[index] ?? 0) + 1;
  }
  return bins;
}

/** Mean of `values`, or null for none. */
export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Index of the largest value (first on ties), or null when every value is 0. */
export function busiestIndex(values: readonly number[]): number | null {
  let best: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i] ?? 0;
    if (value > 0 && (best === null || value > (values[best] ?? 0))) best = i;
  }
  return best;
}
