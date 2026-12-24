'use server';

// Overview server actions (T6.4, SPEC FR-05, CONVENTIONS §8, D-146): the live refreshes of the
// dashboard's three parts. Each re-reads the tenant context from the session (D-88) and calls a
// core read, which authorises (`runs:read`) and runs in withTenant(). Errors become
// `{ ok: false, error }`; nothing else about them reaches the browser.

import {
  getOverviewApprovals,
  getOverviewEvents,
  getOverviewHealth,
  getOverviewRuns,
  getOverviewTraffic,
  getOverviewWork,
  OVERVIEW_RANGES,
  type OverviewApprovals,
  type OverviewEvents,
  type OverviewHealth,
  type OverviewRuns,
  type OverviewTraffic,
  type OverviewWork,
} from '@weir/core';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type OverviewActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'overview-actions',
});

const rangeSchema = z.enum(OVERVIEW_RANGES);
const RANGE_ERROR = 'Choose a time range.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
  validate?: () => string | null,
): Promise<OverviewActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, error: 'Page not found.' };
  // The tenant comes first: another tenant's URL is a 404 before any input is looked at (T8.2).
  const ctx = await getTenantContext(params.data as TenantParams);
  const invalid = validate?.();
  if (invalid) return { ok: false, error: invalid };
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'overview action failed',
    );
    return { ok: false, error: 'Something went wrong. Try again in a moment.' };
  }
}

export async function overviewTrafficAction(
  params: TenantParams,
): Promise<OverviewActionResult<OverviewTraffic>> {
  return run('traffic', params, (ctx) => getOverviewTraffic(ctx));
}

export async function overviewWorkAction(
  params: TenantParams,
): Promise<OverviewActionResult<OverviewWork>> {
  return run('work', params, (ctx) => getOverviewWork(ctx));
}

export async function overviewApprovalsAction(
  params: TenantParams,
): Promise<OverviewActionResult<OverviewApprovals>> {
  return run('approvals', params, (ctx) => getOverviewApprovals(ctx));
}

/** D-312: runs over the range, flow health and the heat strip (the `runs` topic). */
export async function overviewRunsAction(
  params: TenantParams,
  range: unknown,
): Promise<OverviewActionResult<OverviewRuns>> {
  const parsed = rangeSchema.safeParse(range);
  return run(
    'runs',
    params,
    (ctx) => getOverviewRuns(ctx, { range: parsed.data ?? OVERVIEW_RANGES[0] }),
    () => (parsed.success ? null : RANGE_ERROR),
  );
}

/** D-312: gateway traffic over the range by source and block reason (the `events` topic). */
export async function overviewEventsAction(
  params: TenantParams,
  range: unknown,
): Promise<OverviewActionResult<OverviewEvents>> {
  const parsed = rangeSchema.safeParse(range);
  return run(
    'events',
    params,
    (ctx) => getOverviewEvents(ctx, { range: parsed.data ?? OVERVIEW_RANGES[0] }),
    () => (parsed.success ? null : RANGE_ERROR),
  );
}

/** D-312: integrations, knowledge, ledger, hand-offs, guardrails, agents (the `ledger` topic). */
export async function overviewHealthAction(
  params: TenantParams,
  range: unknown,
): Promise<OverviewActionResult<OverviewHealth>> {
  const parsed = rangeSchema.safeParse(range);
  return run(
    'health',
    params,
    (ctx) => getOverviewHealth(ctx, { range: parsed.data ?? OVERVIEW_RANGES[0] }),
    () => (parsed.success ? null : RANGE_ERROR),
  );
}
