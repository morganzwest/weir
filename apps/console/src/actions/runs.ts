'use server';

// Runs and Run page server actions (T2.8, SPEC FR-74, FR-75, FR-78, CONVENTIONS §8, D-104, D-105).
// Each re-reads the tenant context from the session (D-88), validates its input with zod and calls
// a core service, which authorises (`runs:read`, `ledger:read` or `runs:operate`, SPEC §2.1) and
// runs in withTenant(). Domain errors become `{ ok: false, error }`; nothing else about them
// reaches the browser.

import {
  cancelRun,
  countActiveRuns,
  countRecentFailedRuns,
  countRuns,
  getRun,
  listRunLedger,
  listRuns,
  type RunActionResult,
  type RunCounts,
  type RunDetail,
  type RunLedgerItem,
  type RunPage,
  replayRun,
  retryRun,
} from '@weir/core';
import { isWeirError, runListRequestSchema, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type RunsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'runs-actions' });

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const runId = z.string().min(1).max(100);
const countsInput = z.strictObject({ test: z.boolean() });

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<RunsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  // Redirects to sign-in or answers 404 like the page itself (D-88).
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      return { ok: false, code: 'invalid', error: error.detail };
    }
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'runs action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

function parsed<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationFailed(
      'The request is not valid.',
      result.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

/** The newest runs matching the filters, up to the number loaded so far. */
export async function loadRunsAction(
  params: TenantParams,
  input: unknown,
): Promise<RunsActionResult<RunPage>> {
  return run('list', params, (ctx) => listRuns(ctx, parsed(runListRequestSchema, input)));
}

/** Status tab counts (they follow the test toggle only). */
export async function runCountsAction(
  params: TenantParams,
  input: unknown,
): Promise<RunsActionResult<RunCounts>> {
  return run('counts', params, (ctx) => countRuns(ctx, parsed(countsInput, input)));
}

/** Runs running or waiting: the sidebar Runs badge. */
export async function activeRunsCountAction(
  params: TenantParams,
): Promise<RunsActionResult<number>> {
  return run('count_active', params, (ctx) => countActiveRuns(ctx));
}

/** Production runs failed in the last 24 hours: the "n failed" marker after Runs (D-354). */
export async function recentFailedRunsCountAction(
  params: TenantParams,
): Promise<RunsActionResult<number>> {
  return run('count_failed', params, (ctx) => countRecentFailedRuns(ctx));
}

/** One run with its steps, for the Run page. */
export async function runDetailAction(
  params: TenantParams,
  id: unknown,
): Promise<RunsActionResult<RunDetail>> {
  return run('detail', params, (ctx) => getRun(ctx, parsed(runId, id)));
}

/** The Run page's "Ledger entries" card. */
export async function runLedgerAction(
  params: TenantParams,
  id: unknown,
): Promise<RunsActionResult<RunLedgerItem[]>> {
  return run('ledger', params, (ctx) => listRunLedger(ctx, parsed(runId, id)));
}

/** Cancel run (FR-75): needs `runs:operate`, checked by the service. */
export async function cancelRunAction(
  params: TenantParams,
  id: unknown,
): Promise<RunsActionResult<RunActionResult>> {
  return run('cancel', params, (ctx) => cancelRun(ctx, ctx.workspace.id, parsed(runId, id)));
}

/** Retry from failed step (FR-75). */
export async function retryRunAction(
  params: TenantParams,
  id: unknown,
): Promise<RunsActionResult<RunActionResult>> {
  return run('retry', params, (ctx) => retryRun(ctx, ctx.workspace.id, parsed(runId, id)));
}

/** Replay on the latest version (FR-75): a new run, returned so the page can open it. */
export async function replayRunAction(
  params: TenantParams,
  id: unknown,
): Promise<RunsActionResult<RunActionResult>> {
  return run('replay', params, (ctx) => replayRun(ctx, ctx.workspace.id, parsed(runId, id)));
}
