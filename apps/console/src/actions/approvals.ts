'use server';

// Approvals inbox server actions (T4.2, SPEC FR-81, FR-82, FR-84, §2.1, CONVENTIONS §8, D-132,
// D-135, D-279). Each re-reads the tenant context from the session (D-88), validates its input with zod
// and calls a core service, which authorises (`runs:read` to read, `approvals:decide` plus the
// step's role to decide) and runs in withTenant(). Domain errors become `{ ok: false, error }`;
// nothing else about them reaches the browser. Comments are never logged.

import {
  type ApprovalCounts,
  type ApprovalCover,
  type ApprovalDetail,
  type ApprovalListItem,
  countApprovals,
  type DecidedApproval,
  type DelegatedApproval,
  decideApproval,
  delegateApproval,
  getApproval,
  listApprovalCovers,
  listApprovalDelegates,
  listApprovals,
} from '@weir/core';
import {
  approvalInboxRequestSchema,
  delegateApprovalSchema,
  isWeirError,
  type MemberOption,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type ApprovalsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Field messages of an invalid request, for example `comment`. */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'approvals-actions',
});

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const approvalId = z.string().min(1).max(100);
// The shape only: decideApproval() validates the decision and the comment rules itself.
const decisionInput = z.strictObject({
  decision: z.enum(['approved', 'rejected']),
  comment: z.string().max(10_000).optional(),
  /** D-314: the approver's values for the approval's fields (checked by the service). */
  values: z
    .record(z.string().max(64), z.union([z.string().max(20_000), z.number(), z.null()]))
    .optional(),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<ApprovalsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  // Redirects to sign-in or answers 404 like the page itself (D-88).
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) {
        if (issue.path && !fields[issue.path]) fields[issue.path] = issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fields };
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
      'approvals action failed',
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

/** One tab of the inbox (pending oldest first, decided newest first). */
export async function loadApprovalsAction(
  params: TenantParams,
  input: unknown,
): Promise<ApprovalsActionResult<ApprovalListItem[]>> {
  return run('list', params, (ctx) =>
    listApprovals(ctx, parsed(approvalInboxRequestSchema, input)),
  );
}

/** Pending and decided counts: the tabs and the sidebar badge. */
export async function approvalCountsAction(
  params: TenantParams,
): Promise<ApprovalsActionResult<ApprovalCounts>> {
  return run('counts', params, (ctx) => countApprovals(ctx));
}

/** One approval for the detail card. */
export async function approvalDetailAction(
  params: TenantParams,
  id: unknown,
): Promise<ApprovalsActionResult<ApprovalDetail>> {
  return run('detail', params, (ctx) => getApproval(ctx, parsed(approvalId, id)));
}

/** Approve or reject (FR-82): the service checks the role, the comment and the first decision. */
export async function decideApprovalAction(
  params: TenantParams,
  id: unknown,
  input: unknown,
): Promise<ApprovalsActionResult<DecidedApproval>> {
  return run('decide', params, (ctx) =>
    decideApproval(ctx, ctx.workspace.id, parsed(approvalId, id), parsed(decisionInput, input)),
  );
}

/** D-279: the members a pending approval may be handed to. */
export async function approvalDelegatesAction(
  params: TenantParams,
  id: unknown,
): Promise<ApprovalsActionResult<MemberOption[]>> {
  return run('delegates', params, (ctx) => listApprovalDelegates(ctx, parsed(approvalId, id)));
}

/** D-279: hands a pending approval to another member who may decide it. */
export async function delegateApprovalAction(
  params: TenantParams,
  id: unknown,
  input: unknown,
): Promise<ApprovalsActionResult<DelegatedApproval>> {
  return run('delegate', params, (ctx) =>
    delegateApproval(
      ctx,
      ctx.workspace.id,
      parsed(approvalId, id),
      parsed(delegateApprovalSchema, input),
    ),
  );
}

/** D-280: whom the signed-in member covers today, for the inbox banner. */
export async function approvalCoversAction(
  params: TenantParams,
): Promise<ApprovalsActionResult<ApprovalCover[]>> {
  return run('covers', params, (ctx) => listApprovalCovers(ctx));
}
