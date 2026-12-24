// The spend dashboard's figures from spend rows (D-283). Pure: the rows come from
// loadSpendRows() (the daily roll-up for older days, turns and steps for the most recent ones),
// so this can be tested without a database. Amounts stay in micro-pence until the console formats
// them, so the totals never drift by rounding.

import { daysInRange, type SpendRange, type SpendSource } from '@weir/schemas';

/** Spend of one workspace, day, agent, source, provider and model. */
export interface SpendRow {
  workspaceId: string;
  /** `YYYY-MM-DD` in the organisation's time zone. */
  day: string;
  agentId: string;
  source: SpendSource;
  /** Empty when the model call recorded none. */
  provider: string;
  model: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
}

export interface SpendPart {
  calls: number;
  costMicroPence: number;
}

export interface SpendSeries {
  /** `s0` to `s4`: the chart's series keys. */
  key: string;
  label: string;
  /** The summed remainder ("Other workspaces"), drawn in grey. */
  other: boolean;
}

export interface SpendDay {
  day: string;
  costMicroPence: number;
  turnsMicroPence: number;
  stepsMicroPence: number;
  /** Cost per series, in the order of `series`. */
  series: number[];
}

export interface SpendWorkspaceTotal {
  id: string;
  name: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
}

export interface SpendAgentTotal {
  agentId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  deleted: boolean;
  turns: number;
  steps: number;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
}

export interface SpendModelTotal {
  provider: string;
  model: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
}

export interface SpendDashboard {
  days: SpendRange;
  /** First and last day shown, in the organisation's time zone. */
  from: string;
  to: string;
  timeZone: string;
  /** The workspace shown, or null for every workspace. */
  workspaceId: string | null;
  /** Every workspace of the organisation, for the filter. */
  workspaces: { id: string; name: string; archived: boolean }[];
  totals: {
    costMicroPence: number;
    tokensIn: number;
    tokensOut: number;
    turns: SpendPart;
    steps: SpendPart;
  };
  /** What the "Spend by day" bars are split by: workspaces, or agents of one workspace. */
  seriesBy: 'workspace' | 'agent';
  series: SpendSeries[];
  daily: SpendDay[];
  byWorkspace: SpendWorkspaceTotal[];
  topAgents: SpendAgentTotal[];
  models: SpendModelTotal[];
}

export interface SpendNames {
  workspaces: ReadonlyMap<string, { name: string; archived: boolean }>;
  agents: ReadonlyMap<string, { name: string; deleted: boolean }>;
}

/**
 * Bars name at most this many series; the rest are summed into "Other …", so a chart has at most
 * five: four hues that pass the colour checks plus a grey for the rest (D-283).
 */
const SPEND_SERIES_NAMED = 4;
/** The "Top agents" table. */
const SPEND_TOP_AGENTS = 10;

const byCost = <T extends { costMicroPence: number }>(a: T, b: T) =>
  b.costMicroPence - a.costMicroPence;

/** Cost per key, highest first; ties in key order so the result is stable. */
function ranked(rows: readonly SpendRow[], keyOf: (row: SpendRow) => string): string[] {
  const totals = new Map<string, number>();
  for (const row of rows)
    totals.set(keyOf(row), (totals.get(keyOf(row)) ?? 0) + row.costMicroPence);
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key);
}

/** The dashboard for `rows` between `from` and `to`; `workspaceId` narrows it to one workspace. */
export function summariseSpend(input: {
  rows: readonly SpendRow[];
  names: SpendNames;
  days: SpendRange;
  from: string;
  to: string;
  timeZone: string;
  workspaceId: string | null;
}): SpendDashboard {
  const { names, from, to, workspaceId } = input;
  const rows = input.rows.filter(
    (row) =>
      row.day >= from && row.day <= to && (workspaceId === null || row.workspaceId === workspaceId),
  );
  const workspaceName = (id: string) => names.workspaces.get(id)?.name ?? 'Unknown workspace';
  const agentName = (id: string) => names.agents.get(id)?.name ?? 'Unknown agent';

  const totals = {
    costMicroPence: 0,
    tokensIn: 0,
    tokensOut: 0,
    turns: { calls: 0, costMicroPence: 0 },
    steps: { calls: 0, costMicroPence: 0 },
  };
  for (const row of rows) {
    totals.costMicroPence += row.costMicroPence;
    totals.tokensIn += row.tokensIn;
    totals.tokensOut += row.tokensOut;
    // Samples and tests count in the total, not as turns or steps.
    const part = row.source === 'turn' ? totals.turns : row.source === 'step' ? totals.steps : null;
    if (part) {
      part.calls += row.calls;
      part.costMicroPence += row.costMicroPence;
    }
  }

  // Series: workspaces across the organisation, agents within one workspace.
  const seriesBy = workspaceId === null ? 'workspace' : 'agent';
  const seriesKeyOf = (row: SpendRow) => (seriesBy === 'workspace' ? row.workspaceId : row.agentId);
  const order = ranked(rows, seriesKeyOf);
  const shown = order.slice(0, SPEND_SERIES_NAMED);
  const other = order.length > shown.length;
  const series: SpendSeries[] = shown.map((id, i) => ({
    key: `s${i}`,
    label: seriesBy === 'workspace' ? workspaceName(id) : agentName(id),
    other: false,
  }));
  if (other) {
    series.push({
      key: `s${shown.length}`,
      label: seriesBy === 'workspace' ? 'Other workspaces' : 'Other agents',
      other: true,
    });
  }
  const seriesIndex = new Map(shown.map((id, i) => [id, i]));

  const dayIndex = new Map<string, SpendDay>();
  const daily = daysInRange(from, to).map((day) => {
    const entry: SpendDay = {
      day,
      costMicroPence: 0,
      turnsMicroPence: 0,
      stepsMicroPence: 0,
      series: series.map(() => 0),
    };
    dayIndex.set(day, entry);
    return entry;
  });
  for (const row of rows) {
    const entry = dayIndex.get(row.day);
    if (!entry) continue;
    entry.costMicroPence += row.costMicroPence;
    if (row.source === 'turn') entry.turnsMicroPence += row.costMicroPence;
    else if (row.source === 'step') entry.stepsMicroPence += row.costMicroPence;
    const index = seriesIndex.get(seriesKeyOf(row)) ?? shown.length;
    entry.series[index] = (entry.series[index] ?? 0) + row.costMicroPence;
  }

  const workspaceTotals = new Map<string, SpendWorkspaceTotal>();
  const agentTotals = new Map<string, SpendAgentTotal>();
  const modelTotals = new Map<string, SpendModelTotal>();
  for (const row of rows) {
    const ws = workspaceTotals.get(row.workspaceId) ?? {
      id: row.workspaceId,
      name: workspaceName(row.workspaceId),
      calls: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroPence: 0,
    };
    ws.calls += row.calls;
    ws.tokensIn += row.tokensIn;
    ws.tokensOut += row.tokensOut;
    ws.costMicroPence += row.costMicroPence;
    workspaceTotals.set(row.workspaceId, ws);

    const agent = agentTotals.get(row.agentId) ?? {
      agentId: row.agentId,
      name: agentName(row.agentId),
      workspaceId: row.workspaceId,
      workspaceName: workspaceName(row.workspaceId),
      deleted: names.agents.get(row.agentId)?.deleted ?? false,
      turns: 0,
      steps: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroPence: 0,
    };
    if (row.source === 'turn') agent.turns += row.calls;
    else if (row.source === 'step') agent.steps += row.calls;
    agent.tokensIn += row.tokensIn;
    agent.tokensOut += row.tokensOut;
    agent.costMicroPence += row.costMicroPence;
    agentTotals.set(row.agentId, agent);

    const modelKey = `${row.provider}\u0000${row.model}`;
    const model = modelTotals.get(modelKey) ?? {
      provider: row.provider,
      model: row.model,
      calls: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroPence: 0,
    };
    model.calls += row.calls;
    model.tokensIn += row.tokensIn;
    model.tokensOut += row.tokensOut;
    model.costMicroPence += row.costMicroPence;
    modelTotals.set(modelKey, model);
  }

  return {
    days: input.days,
    from,
    to,
    timeZone: input.timeZone,
    workspaceId,
    workspaces: [...names.workspaces.entries()]
      .map(([id, w]) => ({ id, name: w.name, archived: w.archived }))
      .sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name)),
    totals,
    seriesBy,
    series,
    daily,
    byWorkspace: [...workspaceTotals.values()].sort(byCost),
    topAgents: [...agentTotals.values()]
      .sort((a, b) => byCost(a, b) || a.name.localeCompare(b.name))
      .slice(0, SPEND_TOP_AGENTS),
    models: [...modelTotals.values()].sort(
      (a, b) => byCost(a, b) || `${a.provider}${a.model}`.localeCompare(`${b.provider}${b.model}`),
    ),
  };
}
