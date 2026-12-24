'use server';

// Flow builder draft actions (T5.1, SPEC FR-65, D-30, D-143). Each re-reads the tenant context from
// the session (D-88), validates its input and calls the flow storage service, which authorises
// (`flows:write` to save, any member to read) and runs in withTenant(). A save succeeds only when
// `expectedRevision` is the stored `draft_revision`; otherwise the result is `conflict` and the
// builder offers to reload. Drafts are never logged (they may hold personal data in templates).

import { getFlow, saveFlowDraft } from '@weir/core';
import { type FlowDetail, isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type FlowDraftActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

/** What the builder needs back from a save. */
export interface SavedDraft {
  draftRevision: number;
  hasUnpublishedChanges: boolean;
  name: string;
  updatedAt: string;
}

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'flow-draft-actions',
});

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const flowIdSchema = z.string().min(1).max(100);
// The service parses the draft with flowDraftSchema; this only shapes the envelope.
const saveSchema = z.strictObject({
  flowId: flowIdSchema,
  expectedRevision: z.number().int().min(1),
  draft: z.unknown(),
  name: z.string().max(200).optional(),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<FlowDraftActionResult<T>> {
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
      'flow draft action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

/** Saves the canvas draft and, when it changed, the flow name (FR-65). Needs `flows:write`. */
export async function saveFlowDraftAction(
  params: TenantParams,
  input: unknown,
): Promise<FlowDraftActionResult<SavedDraft>> {
  return run('save', params, async (ctx) => {
    const parsed = saveSchema.safeParse(input);
    if (!parsed.success) throw new ValidationFailed('The request is not valid.', []);
    const { flowId, expectedRevision, draft, name } = parsed.data;
    const detail = await saveFlowDraft(ctx, ctx.workspace.id, flowId, {
      expectedRevision,
      draft: draft as never,
      ...(name === undefined ? {} : { name }),
    });
    return {
      draftRevision: detail.draftRevision,
      hasUnpublishedChanges: detail.hasUnpublishedChanges,
      name: detail.name,
      updatedAt: detail.updatedAt,
    };
  });
}

/** The flow as stored now, for "Reload" after a conflict. */
export async function loadFlowAction(
  params: TenantParams,
  flowId: unknown,
): Promise<FlowDraftActionResult<FlowDetail>> {
  return run('load', params, async (ctx) => {
    const id = flowIdSchema.safeParse(flowId);
    if (!id.success) throw new ValidationFailed('The request is not valid.', []);
    return getFlow(ctx, ctx.workspace.id, id.data);
  });
}
