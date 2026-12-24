'use server';

// Shadow mode server actions (D-320, CONVENTIONS §8). Each re-reads the tenant context from the
// session (D-88), checks its arguments with zod and calls a core service, which authorises
// (`agents:write` starts, reruns and changes verdicts; reading a run needs `events:read`) and runs
// in withTenant(). Starting reads HubSpot through the workspace's connection with the vault and
// the HubSpot app from the environment. Domain errors become `{ ok: false, error }`; nothing
// about a ticket, a reply or a verdict is logged.

import {
  getShadowBatch,
  getShadowRun,
  hubspotOAuthClientFromEnv,
  listShadowBatches,
  listShadowInboxes,
  overrideShadowVerdict,
  rerunShadowBatch,
  rerunShadowRun,
  type ShadowBatchRef,
  type ShadowBatchView,
  type ShadowRunView,
  startShadowBatch,
  startShadowRun,
} from '@weir/core';
import {
  isWeirError,
  type OverrideShadowVerdictInput,
  type RerunShadowBatchInput,
  type RerunShadowInput,
  type StartShadowBatchInput,
  type StartShadowRunInput,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { providerKeyDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';
import type { AgentsActionResult } from './agents';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'shadow-actions' });

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const id = z.string().min(1).max(100);

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<AgentsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of error.issues) {
        if (issue.path && !(issue.path in fieldErrors)) fieldErrors[issue.path] = issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fieldErrors };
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
      'shadow action failed',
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

/** "Shadow a ticket": reads the ticket from HubSpot and queues the replay. */
export async function startShadowRunAction(
  params: TenantParams,
  input: StartShadowRunInput,
): Promise<AgentsActionResult<ShadowRunView>> {
  return run('start', params, (ctx) =>
    startShadowRun(ctx, ctx.workspace.id, input, {
      vault: providerKeyDeps().vault,
      oauth: hubspotOAuthClientFromEnv(),
    }),
  );
}

/** One run for the Shadow sheet (polled while it runs). */
export async function shadowRunAction(
  params: TenantParams,
  shadowRunId: unknown,
): Promise<AgentsActionResult<ShadowRunView>> {
  return run('view', params, (ctx) => getShadowRun(ctx, ctx.workspace.id, parsed(id, shadowRunId)));
}

/** "Run again", optionally with another agent version. */
export async function rerunShadowAction(
  params: TenantParams,
  shadowRunId: unknown,
  input: RerunShadowInput,
): Promise<AgentsActionResult<ShadowRunView>> {
  return run('rerun', params, (ctx) =>
    rerunShadowRun(ctx, ctx.workspace.id, parsed(id, shadowRunId), input),
  );
}

/** "Change verdict" on one reply. */
export async function overrideShadowVerdictAction(
  params: TenantParams,
  shadowRunId: unknown,
  input: OverrideShadowVerdictInput,
): Promise<AgentsActionResult<ShadowRunView>> {
  return run('verdict', params, (ctx) =>
    overrideShadowVerdict(ctx, ctx.workspace.id, parsed(id, shadowRunId), input),
  );
}

// D-323: batch Shadow.

const hubspotDeps = () => ({
  vault: providerKeyDeps().vault,
  oauth: hubspotOAuthClientFromEnv(),
});

/** The HubSpot inboxes for "Shadow many tickets". */
export async function shadowInboxesAction(
  params: TenantParams,
): Promise<AgentsActionResult<Awaited<ReturnType<typeof listShadowInboxes>>>> {
  return run('inboxes', params, (ctx) => listShadowInboxes(ctx, ctx.workspace.id, hubspotDeps()));
}

/** "Shadow many tickets": picks the tickets and queues the batch. */
export async function startShadowBatchAction(
  params: TenantParams,
  input: StartShadowBatchInput,
): Promise<AgentsActionResult<ShadowBatchView>> {
  return run('batch_start', params, (ctx) =>
    startShadowBatch(ctx, ctx.workspace.id, input, hubspotDeps()),
  );
}

/** "Run these tickets again" with another version. */
export async function rerunShadowBatchAction(
  params: TenantParams,
  batchId: unknown,
  input: RerunShadowBatchInput,
): Promise<AgentsActionResult<ShadowBatchView>> {
  return run('batch_rerun', params, (ctx) =>
    rerunShadowBatch(ctx, ctx.workspace.id, parsed(id, batchId), input),
  );
}

/** One batch for its page (polled while its runs go). */
export async function shadowBatchAction(
  params: TenantParams,
  batchId: unknown,
): Promise<AgentsActionResult<ShadowBatchView>> {
  return run('batch_view', params, (ctx) =>
    getShadowBatch(ctx, ctx.workspace.id, parsed(id, batchId)),
  );
}

/** The agent's newest batches. */
export async function shadowBatchesAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<ShadowBatchRef[]>> {
  return run('batch_list', params, (ctx) =>
    listShadowBatches(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}
