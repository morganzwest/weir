'use server';

// Spend alert server actions (SPEC FR-47, FR-102, D-284): add, edit, pause or resume and delete a
// rule on Settings > Billing and usage. Each re-reads the tenant context from the session (D-88)
// and calls the @weir/core service, which authorises (`org:update`), validates and runs in
// withTenant(). Domain errors become `{ ok: false, code, error }`; nothing else reaches the browser.

import {
  createSpendAlert,
  deleteSpendAlert,
  type SettingsActor,
  type SpendAlertView,
  setSpendAlertPaused,
  updateSpendAlert,
} from '@weir/core';
import { isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type SpendActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'spend-actions' });

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: TenantParams,
  fn: (actor: SettingsActor) => Promise<T>,
): Promise<SpendActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  const actor: SettingsActor = {
    tenant: ctx.tenant,
    workspace: { id: ctx.workspace.id },
    role: ctx.role,
    user: { id: ctx.user.id, name: ctx.user.name },
  };
  try {
    return { ok: true, value: await fn(actor) };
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
      'spend action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const idOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** "Add spend alert". */
export async function createSpendAlertAction(
  params: TenantParams,
  input: unknown,
): Promise<SpendActionResult<SpendAlertView>> {
  return run('create_spend_alert', params, (actor) => createSpendAlert(actor, input));
}

/** "Save" in "Edit spend alert": the condition only. */
export async function updateSpendAlertAction(
  params: TenantParams,
  ruleId: unknown,
  input: unknown,
): Promise<SpendActionResult<{ changed: boolean }>> {
  return run('update_spend_alert', params, (actor) => updateSpendAlert(actor, idOf(ruleId), input));
}

/** "Pause" and "Resume". */
export async function setSpendAlertPausedAction(
  params: TenantParams,
  ruleId: unknown,
  paused: unknown,
): Promise<SpendActionResult<{ changed: boolean }>> {
  return run('pause_spend_alert', params, (actor) =>
    setSpendAlertPaused(actor, idOf(ruleId), paused === true),
  );
}

/** "Delete" after the confirmation. */
export async function deleteSpendAlertAction(
  params: TenantParams,
  ruleId: unknown,
): Promise<SpendActionResult<null>> {
  return run('delete_spend_alert', params, async (actor) => {
    await deleteSpendAlert(actor, idOf(ruleId));
    return null;
  });
}
