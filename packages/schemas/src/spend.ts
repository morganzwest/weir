// Spend dashboard, spend alerts and invoice downloads (SPEC FR-47, FR-102, FR-120; D-159,
// D-283 to D-285). Shared by @weir/core (validation, the daily spend roll-up, the alert check) and
// apps/console (filters, forms, copy).
//
// Spend is model cost: agent turns plus flow agent steps, test runs and the Playground included,
// exactly what an agent's daily budget counts (D-123, D-125). Money is integer pence and model
// cost integer micro-pence (D-118); days and months are calendar days and months in the
// organisation's time zone (NFR-09).

import { z } from 'zod';
import { formatPence } from './agent';
import { typeIdString } from './event';

// ---------------------------------------------------------------------------------------------
// Days

/** 1p in micro-pence (D-118). */
export const MICRO_PENCE_PER_PENNY = 1_000_000;

/** `YYYY-MM-DD` of `now` in `timeZone` (an unknown zone counts in UTC). */
export function dayInTimeZone(now: Date, timeZone: string): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = format(timeZone);
  } catch {
    parts = format('UTC');
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '01';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** `day` (`YYYY-MM-DD`) moved by `n` calendar days. */
export function addDays(day: string, n: number): string {
  const [year = 1970, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + n)).toISOString().slice(0, 10);
}

/** Every day from `from` to `to`, both included, oldest first. */
export function daysInRange(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

/** The first day of the month `day` falls in. */
export const monthStart = (day: string): string => `${day.slice(0, 7)}-01`;

// ---------------------------------------------------------------------------------------------
// Dashboard

/** Ranges the dashboard offers, in days ending today (D-283). */
export const SPEND_RANGES = [30, 90] as const;
export type SpendRange = (typeof SPEND_RANGES)[number];

/**
 * Days read live from turns and steps (today and the two before); older days come from the
 * nightly roll-up, which recounts the same days so a late row or a failed night heals (D-283).
 */
export const SPEND_LIVE_DAYS = 3;

/** Days an organisation's first roll-up fills in, so history appears straight away (D-283). */
export const SPEND_BACKFILL_DAYS = 90;

/** D-283: conversation turns, flow agent steps, "How this sounds" samples (D-232) and agent tests (D-288). */
export const SPEND_SOURCES = ['turn', 'step', 'preview', 'test'] as const;
export type SpendSource = (typeof SPEND_SOURCES)[number];

/** The dashboard's filters. */
export const spendDashboardQuerySchema = z.strictObject({
  days: z.union([z.literal(30), z.literal(90)]),
  workspaceId: typeIdString('ws').nullable(),
});
export type SpendDashboardQuery = z.infer<typeof spendDashboardQuerySchema>;

/**
 * The filters from the Billing tab's search params (`range`, `workspace`). Anything unreadable is
 * the default (30 days, every workspace), so a hand-edited URL still shows a page.
 */
export function parseSpendView(params: {
  range?: unknown;
  workspace?: unknown;
}): SpendDashboardQuery {
  const days = params.range === '90' ? 90 : 30;
  const parsed = typeIdString('ws').safeParse(params.workspace);
  return { days, workspaceId: parsed.success ? parsed.data : null };
}

// ---------------------------------------------------------------------------------------------
// Alerts

/**
 * `daily`: the scope's spend today reaches an amount. `monthly`: its spend this month reaches an
 * amount. `budget_percent`: an agent's spend today reaches a share of its daily budget (D-284).
 */
export const SPEND_ALERT_KINDS = ['daily', 'monthly', 'budget_percent'] as const;
export type SpendAlertKind = (typeof SPEND_ALERT_KINDS)[number];

export const SPEND_ALERT_STATUSES = ['active', 'paused'] as const;
export type SpendAlertStatus = (typeof SPEND_ALERT_STATUSES)[number];

export const SPEND_ALERT_LIMITS = {
  /** £1,000,000. */
  thresholdPenceMax: 100_000_000,
  percentMin: 1,
  percentMax: 100,
  perWorkspace: 50,
} as const;

/** Fixed copy of the spend services and forms (D-284, D-285). */
export const SPEND_COPY = {
  notFound: 'Spend alert not found.',
  check: 'Check the spend alert.',
  workspace: 'Choose a workspace.',
  agent: 'Choose an agent.',
  agentGone: 'This agent no longer exists. Choose another.',
  amount: 'Enter an amount from £0.01 to £1,000,000.',
  percent: 'Enter a percentage from 1 to 100.',
  percentNeedsAgent: 'A share of a daily budget needs an agent. Choose one.',
  tooMany: 'A workspace can have at most 50 spend alerts. Delete one first.',
  invoiceNotFound: 'Invoice not found.',
} as const;

const amountSchema = z
  .number({ message: SPEND_COPY.amount })
  .int(SPEND_COPY.amount)
  .min(1, SPEND_COPY.amount)
  .max(SPEND_ALERT_LIMITS.thresholdPenceMax, SPEND_COPY.amount);

const percentSchema = z
  .number({ message: SPEND_COPY.percent })
  .int(SPEND_COPY.percent)
  .min(SPEND_ALERT_LIMITS.percentMin, SPEND_COPY.percent)
  .max(SPEND_ALERT_LIMITS.percentMax, SPEND_COPY.percent);

/** What a rule asks: an amount for `daily` and `monthly`, a percentage for `budget_percent`. */
export interface SpendAlertCondition {
  kind: SpendAlertKind;
  thresholdPence: number | null;
  percent: number | null;
}

const conditionShape = {
  kind: z.enum(SPEND_ALERT_KINDS, { message: SPEND_COPY.check }),
  thresholdPence: amountSchema.nullable().default(null),
  percent: percentSchema.nullable().default(null),
};

/** Field problems of a condition for `agentId` (null for a whole workspace). */
function conditionIssues(
  value: SpendAlertCondition & { agentId: string | null },
): { path: string; message: string }[] {
  if (value.kind === 'budget_percent') {
    if (value.agentId === null) return [{ path: 'agentId', message: SPEND_COPY.percentNeedsAgent }];
    if (value.percent === null) return [{ path: 'percent', message: SPEND_COPY.percent }];
    return [];
  }
  return value.thresholdPence === null
    ? [{ path: 'thresholdPence', message: SPEND_COPY.amount }]
    : [];
}

/** Keeps only the value the kind uses (an amount or a percentage). */
const normalised = <T extends SpendAlertCondition>(value: T): T =>
  value.kind === 'budget_percent'
    ? { ...value, thresholdPence: null }
    : { ...value, percent: null };

/** "Add spend alert": what it watches (a workspace, or one agent in it) and when it tells. */
export const createSpendAlertSchema = z
  .strictObject({
    workspaceId: typeIdString('ws'),
    agentId: typeIdString('ag').nullable().default(null),
    ...conditionShape,
  })
  .superRefine((value, ctx) => {
    for (const issue of conditionIssues(value)) {
      ctx.addIssue({ code: 'custom', path: [issue.path], message: issue.message });
    }
  })
  .transform(normalised);
export type CreateSpendAlert = z.input<typeof createSpendAlertSchema>;

/**
 * "Edit spend alert": the condition only. What a rule watches is fixed; watching something else
 * is a new rule. The service checks a percentage against the rule's agent.
 */
export const updateSpendAlertSchema = z.strictObject(conditionShape).transform(normalised);
export type UpdateSpendAlert = z.input<typeof updateSpendAlertSchema>;

/** Problems of `condition` on a rule watching `agentId`, for the update path. */
export const spendAlertConditionIssues = conditionIssues;

/** "Daily spend reaches £50.00", as the list, the dialog and the ledger say it. */
export function spendAlertConditionText(condition: SpendAlertCondition): string {
  switch (condition.kind) {
    case 'daily':
      return `Daily spend reaches ${formatPence(condition.thresholdPence ?? 0)}`;
    case 'monthly':
      return `Monthly spend reaches ${formatPence(condition.thresholdPence ?? 0)}`;
    case 'budget_percent':
      return `Spend today reaches ${condition.percent ?? 0}% of the daily budget`;
  }
}

/**
 * The period a rule fires at most once in (D-284): the day (`YYYY-MM-DD`) for daily amounts and
 * budget shares, the month (`YYYY-MM`) for monthly amounts, from today in the organisation's zone.
 */
export function spendAlertPeriod(kind: SpendAlertKind, today: string): string {
  return kind === 'monthly' ? today.slice(0, 7) : today;
}

/** `today` or `this month`, for "£12.30 today". */
export const spendAlertPeriodWords = (kind: SpendAlertKind): string =>
  kind === 'monthly' ? 'this month' : 'today';

/**
 * Whether `spentMicroPence` has reached the rule's limit: the amount for `daily` and `monthly`,
 * `percent` of `budgetPence` for `budget_percent`. Integer maths, so £50.00 exactly reaches £50.00.
 */
export function spendAlertReached(
  condition: SpendAlertCondition,
  spentMicroPence: number,
  budgetPence: number | null,
): boolean {
  if (condition.kind === 'budget_percent') {
    if (budgetPence === null || budgetPence <= 0 || condition.percent === null) return false;
    return spentMicroPence * 100 >= budgetPence * MICRO_PENCE_PER_PENNY * condition.percent;
  }
  if (condition.thresholdPence === null) return false;
  return spentMicroPence >= condition.thresholdPence * MICRO_PENCE_PER_PENNY;
}

/** Micro-pence rounded to whole pence for display (half up). */
export const microToPence = (microPence: number): number =>
  Math.round(microPence / MICRO_PENCE_PER_PENNY);

/** `£12.30` from micro-pence. */
export const formatMicroPenceAsPounds = (microPence: number): string =>
  formatPence(microToPence(microPence));

// ---------------------------------------------------------------------------------------------
// Invoices

/** An invoice number as finance records it (`recordInvoiceSchema`). */
export const invoiceNumberSchema = z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,39}$/);
