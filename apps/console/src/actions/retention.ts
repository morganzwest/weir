'use server';

// Retention tab server action (T6.3, SPEC FR-96, D-151). Re-reads the tenant context from the
// session (D-88) and calls updateRetention(), which authorises (`retention:write`), validates,
// refuses a stale form and runs in withTenant(). Domain errors become `{ ok: false, error }`;
// nothing else about them reaches the browser.

import { type RetentionSnapshot, updateRetention } from '@weir/core';
import { isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type RetentionActionResult =
  | { ok: true; value: { changed: boolean; settings: RetentionSnapshot } }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'retention-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

/** "Save retention" (FR-96): writes the settings and `retention.updated`. */
export async function saveRetentionAction(
  rawParams: TenantParams,
  input: unknown,
): Promise<RetentionActionResult> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return {
      ok: true,
      value: await updateRetention(
        { tenant: ctx.tenant, role: ctx.role, workspace: { id: ctx.workspace.id } },
        input,
      ),
    };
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
        action: 'save',
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'retention action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}
