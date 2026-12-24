'use server';

// Settings server actions (T7.9, SPEC FR-04, FR-120, D-159): General, Workspaces, Billing and
// Data and privacy. Each re-reads the tenant context from the session (D-88) and calls the
// @weir/core service, which authorises, validates and runs in withTenant(). Domain errors
// become `{ ok: false, code, error }`; nothing else about them reaches the browser.

import {
  archiveWorkspace,
  createWorkspace,
  type OrgExportStatus,
  type OrgGeneral,
  renameWorkspace,
  requestOrgExport,
  requestPlanChange,
  restoreWorkspace,
  type SettingsActor,
  updateOrgGeneral,
} from '@weir/core';
import { isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type SettingsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'settings-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: TenantParams,
  fn: (actor: SettingsActor) => Promise<T>,
): Promise<SettingsActionResult<T>> {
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
      'settings action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

/** "Save" on General: name and time zone (`org.updated`). */
export async function saveOrgGeneralAction(
  params: TenantParams,
  input: unknown,
): Promise<SettingsActionResult<{ changed: string[]; general: OrgGeneral }>> {
  return run('general', params, (actor) => updateOrgGeneral(actor, input));
}

/** "New workspace" (FR-04): returns the new workspace to open. */
export async function createWorkspaceAction(
  params: TenantParams,
  input: unknown,
): Promise<SettingsActionResult<{ id: string; name: string }>> {
  return run('create_workspace', params, (actor) => createWorkspace(actor, input));
}

export async function renameWorkspaceAction(
  params: TenantParams,
  input: unknown,
): Promise<SettingsActionResult<{ changed: boolean }>> {
  return run('rename_workspace', params, (actor) => renameWorkspace(actor, input));
}

export async function archiveWorkspaceAction(
  params: TenantParams,
  input: unknown,
): Promise<SettingsActionResult<{ primaryWorkspaceId: string }>> {
  return run('archive_workspace', params, (actor) => archiveWorkspace(actor, input));
}

export async function restoreWorkspaceAction(
  params: TenantParams,
  workspaceId: unknown,
): Promise<SettingsActionResult<null>> {
  return run('restore_workspace', params, async (actor) => {
    await restoreWorkspace(actor, typeof workspaceId === 'string' ? workspaceId : '');
    return null;
  });
}

export async function requestPlanChangeAction(
  params: TenantParams,
  input: unknown,
): Promise<SettingsActionResult<null>> {
  return run('plan_request', params, async (actor) => {
    await requestPlanChange(actor, input);
    return null;
  });
}

export async function requestOrgExportAction(
  params: TenantParams,
): Promise<SettingsActionResult<OrgExportStatus>> {
  return run('org_export', params, (actor) => requestOrgExport(actor));
}
