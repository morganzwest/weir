'use server';

// Settings > Members, "Provisioning (SCIM)" (T7.4, FR-13, ADR 0003): generate, rotate and revoke
// the organisation's SCIM token (shown once) and map identity provider groups to roles. Each action
// re-reads the tenant context from the session (D-88); core authorises (`scim:manage`), validates
// and writes the ledger. The token is returned to the caller once and never logged.

import {
  createScimToken,
  getScimSettings,
  revokeScimToken,
  rotateScimToken,
  type ScimSettings,
  setScimGroupRole,
} from '@weir/core';
import { AUTH_COPY, isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'scim-actions' });

export type ScimActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
    };

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<ScimActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      return { ok: false, code: 'invalid', error: error.issues[0]?.message ?? error.detail };
    }
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'scim action failed',
    );
    return { ok: false, code: 'failed', error: AUTH_COPY.somethingWentWrong };
  }
}

const actor = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.member.role });

/** "Generate token": the new token (shown once) and the refreshed card. */
export async function createScimTokenAction(
  params: unknown,
  input: unknown,
): Promise<ScimActionResult<{ token: string; settings: ScimSettings }>> {
  return run('create-token', params, async (ctx) => {
    const { token } = await createScimToken(actor(ctx), input);
    return { token, settings: await getScimSettings(actor(ctx)) };
  });
}

/** "Rotate": a second token; the old one works until revoked. */
export async function rotateScimTokenAction(
  params: unknown,
  input: unknown,
): Promise<ScimActionResult<{ token: string; settings: ScimSettings }>> {
  return run('rotate-token', params, async (ctx) => {
    const { token } = await rotateScimToken(actor(ctx), input);
    return { token, settings: await getScimSettings(actor(ctx)) };
  });
}

export async function revokeScimTokenAction(
  params: unknown,
  input: unknown,
): Promise<ScimActionResult<ScimSettings>> {
  return run('revoke-token', params, async (ctx) => {
    await revokeScimToken(actor(ctx), input);
    return getScimSettings(actor(ctx));
  });
}

/** The group's role select: applies at once and recomputes its members' roles. */
export async function setScimGroupRoleAction(
  params: unknown,
  input: unknown,
): Promise<ScimActionResult<{ changedMembers: number; settings: ScimSettings }>> {
  return run('group-role', params, async (ctx) => {
    const { changedMembers } = await setScimGroupRole(actor(ctx), input);
    return { changedMembers, settings: await getScimSettings(actor(ctx)) };
  });
}
