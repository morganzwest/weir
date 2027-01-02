'use server';

// Flows list and builder actions (T5.5, SPEC FR-60, FR-64, FR-66..69, D-30, D-32, D-152). Each
// re-reads the tenant context from the session (D-88), validates its input with zod and calls a
// flow service, which authorises again and runs in withTenant(). Drafts, payloads and change notes
// are never logged (they may hold personal data); failures log the action name and IDs only.

import {
  countActiveFlowRuns,
  createFlow,
  deleteFlow,
  duplicateFlow,
  type FlowActivity,
  type FlowListRows,
  type FlowTestRunResult,
  type FlowVersionRow,
  getFlowActivity,
  getFlowVersion,
  listFlowRows,
  listFlowVersionRows,
  pauseFlow,
  publishFlow,
  restoreFlowVersion,
  resumeFlow,
  startFlowTestRun,
  validateFlowDraft,
} from '@weir/core';
import {
  type FlowDefinition,
  type FlowDetail,
  type FlowIssue,
  type FlowVersionSummary,
  isWeirError,
  TEST_EFFECTS,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type FlowsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'flows-actions' });

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const flowIdSchema = z.string().min(1).max(100);
const revisionSchema = z.number().int().min(1);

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

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<FlowsActionResult<T>> {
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
      'flows action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

const listSchema = z.strictObject({
  status: z.enum(['all', 'active', 'paused', 'draft']),
  search: z.string().max(200),
});

/** The Flows list with tab counts (build-pages §2). Any member. */
export async function listFlowRowsAction(
  params: TenantParams,
  input: unknown,
): Promise<FlowsActionResult<FlowListRows>> {
  return run('list', params, (ctx) =>
    listFlowRows(ctx, ctx.workspace.id, parsed(listSchema, input)),
  );
}

const createSchema = z.strictObject({
  name: z.string().max(200),
  description: z.string().max(1000).optional(),
  draft: z.unknown(),
});

/** New flow (build-pages §2.1). Needs `flows:write`; returns the new flow's ID. */
export async function createFlowAction(
  params: TenantParams,
  input: unknown,
): Promise<FlowsActionResult<{ id: string }>> {
  return run('create', params, async (ctx) => {
    const { name, description, draft } = parsed(createSchema, input);
    const flow = await createFlow(ctx, ctx.workspace.id, {
      name,
      ...(description === undefined ? {} : { description }),
      draft: draft as never,
    });
    return { id: flow.id };
  });
}

/** Duplicate (FR-69): a new draft "{name} (copy)". Returns its ID. */
export async function duplicateFlowAction(
  params: TenantParams,
  flowId: unknown,
): Promise<FlowsActionResult<{ id: string }>> {
  return run('duplicate', params, async (ctx) => {
    const flow = await duplicateFlow(ctx, ctx.workspace.id, parsed(flowIdSchema, flowId));
    return { id: flow.id };
  });
}

/** Pause (`paused: true`) or resume (FR-69). Returns the new status. */
export async function setFlowPausedAction(
  params: TenantParams,
  flowId: unknown,
  paused: unknown,
): Promise<FlowsActionResult<{ status: FlowDetail['status'] }>> {
  return run(paused ? 'pause' : 'resume', params, async (ctx) => {
    const id = parsed(flowIdSchema, flowId);
    const flow = parsed(z.boolean(), paused)
      ? await pauseFlow(ctx, ctx.workspace.id, id)
      : await resumeFlow(ctx, ctx.workspace.id, id);
    return { status: flow.status };
  });
}

/** Delete with typed confirmation (FR-69, D-12). */
export async function deleteFlowAction(
  params: TenantParams,
  flowId: unknown,
  confirmName: unknown,
): Promise<FlowsActionResult<null>> {
  return run('delete', params, async (ctx) => {
    await deleteFlow(ctx, ctx.workspace.id, parsed(flowIdSchema, flowId), {
      confirmName: parsed(z.string().max(300), confirmName),
    });
    return null;
  });
}

/** Non-test runs of the flow that are queued, running or waiting (publish and delete copy). */
export async function activeFlowRunsAction(
  params: TenantParams,
  flowId: unknown,
): Promise<FlowsActionResult<number>> {
  return run('active-runs', params, (ctx) =>
    countActiveFlowRuns(ctx, ctx.workspace.id, parsed(flowIdSchema, flowId)),
  );
}

/** The builder's run figures: flow panel stats, recent runs and live traffic (build-pages §3.4, §3.5). */
export async function flowActivityAction(
  params: TenantParams,
  flowId: unknown,
): Promise<FlowsActionResult<FlowActivity>> {
  return run('activity', params, (ctx) =>
    getFlowActivity(ctx, ctx.workspace.id, parsed(flowIdSchema, flowId)),
  );
}

/** Live validation of the builder's (unsaved) draft (FR-64). Needs `flows:write`. */
export async function validateFlowDraftAction(
  params: TenantParams,
  draft: unknown,
  flowId?: unknown,
): Promise<FlowsActionResult<FlowIssue[]>> {
  return run('validate', params, async (ctx) => {
    // D-248: the flow the draft belongs to, so a step that runs it is refused.
    const id = flowId === undefined ? undefined : parsed(flowIdSchema, flowId);
    const result = await validateFlowDraft(ctx, ctx.workspace.id, draft, id);
    return [...result.issues];
  });
}

/** The definition of a published version (publish diff, restore to draft). */
export async function flowVersionAction(
  params: TenantParams,
  flowId: unknown,
  version: unknown,
): Promise<FlowsActionResult<FlowDefinition>> {
  return run('version', params, async (ctx) => {
    const detail = await getFlowVersion(
      ctx,
      ctx.workspace.id,
      parsed(flowIdSchema, flowId),
      parsed(revisionSchema, version),
    );
    return detail.definition;
  });
}

/** Version history rows (FR-68). */
export async function flowVersionsAction(
  params: TenantParams,
  flowId: unknown,
): Promise<FlowsActionResult<FlowVersionRow[]>> {
  return run('versions', params, (ctx) =>
    listFlowVersionRows(ctx, ctx.workspace.id, parsed(flowIdSchema, flowId)),
  );
}

const publishSchema = z.strictObject({
  expectedRevision: revisionSchema,
  note: z.string().max(600),
});

/** Publish the saved draft as the next version (FR-66). Needs `flows:publish`. */
export async function publishFlowAction(
  params: TenantParams,
  flowId: unknown,
  input: unknown,
): Promise<FlowsActionResult<{ flow: FlowDetail; version: FlowVersionSummary }>> {
  return run('publish', params, (ctx) =>
    publishFlow(ctx, ctx.workspace.id, parsed(flowIdSchema, flowId), parsed(publishSchema, input)),
  );
}

const restoreSchema = z.strictObject({ expectedRevision: revisionSchema, version: revisionSchema });

/** Discard unpublished changes: the live version becomes the draft again (FR-68). */
export async function restoreFlowVersionAction(
  params: TenantParams,
  flowId: unknown,
  input: unknown,
): Promise<FlowsActionResult<FlowDetail>> {
  return run('restore', params, (ctx) =>
    restoreFlowVersion(
      ctx,
      ctx.workspace.id,
      parsed(flowIdSchema, flowId),
      parsed(restoreSchema, input),
    ),
  );
}

const testRunSchema = z.strictObject({
  expectedRevision: revisionSchema,
  data: z.record(z.string(), z.unknown()),
  effects: z.enum(TEST_EFFECTS).default('simulate'),
});

/** Test run of the saved draft (FR-67, D-32). Needs `flows:write` and `events:send`. */
export async function startFlowTestRunAction(
  params: TenantParams,
  flowId: unknown,
  input: unknown,
): Promise<FlowsActionResult<FlowTestRunResult>> {
  return run('test-run', params, (ctx) =>
    startFlowTestRun(
      ctx,
      ctx.workspace.id,
      parsed(flowIdSchema, flowId),
      parsed(testRunSchema, input),
    ),
  );
}
