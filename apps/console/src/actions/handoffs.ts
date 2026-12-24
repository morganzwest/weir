'use server';

// Hand-off server actions (D-275, D-276). Each re-reads the tenant context from the session (D-88)
// and calls a core service, which authorises by role and workspace and validates: the settings and
// the contract need Owner or Admin (`api_keys:manage`), reading needs `runs:read`, giving back
// needs an approver or above.

import {
  addHandoffContract,
  countOpenHandoffs,
  getHandoff,
  giveBackHandoff,
  hubspotConnectionOptions,
  listHandoffs,
  saveHandoffSettings,
} from '@weir/core';
import {
  type HandoffSettingsView,
  type HandoffView,
  type HubspotUserOption,
  isWeirError,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { providerKeyDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type HandoffActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'handoffs-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<HandoffActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) {
        const [first] = issue.path.split('.');
        fields[first || 'form'] ??= issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fields };
    }
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'hand-off action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const actorOf = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const statusOf = (value: unknown): { status?: 'open' | 'returned' } =>
  value === 'open' || value === 'returned' ? { status: value } : {};

export async function listHandoffsAction(
  params: TenantParams,
  status: unknown,
): Promise<HandoffActionResult<HandoffView[]>> {
  return run('handoffs list', params, (ctx) =>
    listHandoffs(actorOf(ctx), ctx.workspace.id, statusOf(status)),
  );
}

/** Open hand-offs: the side panel count and the Operate rail badge (D-354). */
export async function openHandoffsCountAction(
  params: TenantParams,
): Promise<HandoffActionResult<number>> {
  return run('handoffs count', params, (ctx) => countOpenHandoffs(actorOf(ctx), ctx.workspace.id));
}

export async function getHandoffAction(
  params: TenantParams,
  handoffId: unknown,
): Promise<HandoffActionResult<HandoffView>> {
  return run('handoff get', params, (ctx) =>
    getHandoff(actorOf(ctx), ctx.workspace.id, str(handoffId)),
  );
}

/** "Give back to agent": the conversation's agents answer again. */
export async function giveBackHandoffAction(
  params: TenantParams,
  handoffId: unknown,
): Promise<HandoffActionResult<HandoffView>> {
  return run('handoff give back', params, (ctx) =>
    giveBackHandoff(actorOf(ctx), ctx.workspace.id, str(handoffId)),
  );
}

export async function saveHandoffSettingsAction(
  params: TenantParams,
  input: unknown,
): Promise<HandoffActionResult<HandoffSettingsView>> {
  return run('handoff settings', params, (ctx) =>
    saveHandoffSettings(actorOf(ctx), ctx.workspace.id, input as never),
  );
}

export async function addHandoffContractAction(
  params: TenantParams,
): Promise<HandoffActionResult<HandoffSettingsView>> {
  return run('handoff contract', params, (ctx) =>
    addHandoffContract(actorOf(ctx), ctx.workspace.id),
  );
}

/** The users of a connected HubSpot account, for the assignee choice (read live). */
export async function handoffAssigneeOptionsAction(
  params: TenantParams,
  hubspotConnectionId: unknown,
): Promise<HandoffActionResult<HubspotUserOption[]>> {
  return run('handoff assignees', params, async (ctx) => {
    const options = await hubspotConnectionOptions(
      actorOf(ctx),
      ctx.workspace.id,
      str(hubspotConnectionId),
      { vault: providerKeyDeps().vault },
    );
    return options.users;
  });
}
