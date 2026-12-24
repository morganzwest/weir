'use server';

// Settings > General "Two-factor authentication" (T7.2, FR-10, D-36, D-160). Re-reads the tenant
// context from the session (D-88); the core service checks `members:manage`, writes the setting
// and its `org.updated` ledger entry.

import { setRequireTwoFactor } from '@weir/core';
import { isWeirError } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'two-factor-policy',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

export type TwoFactorPolicyResult =
  | { ok: true; requireMfa: boolean; changed: boolean }
  | { ok: false; error: string };

export async function setRequireTwoFactorAction(
  rawParams: unknown,
  input: unknown,
): Promise<TwoFactorPolicyResult> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    const result = await setRequireTwoFactor({ tenant: ctx.tenant, role: ctx.role }, input);
    return { ok: true, ...result };
  } catch (error) {
    if (isWeirError(error)) return { ok: false, error: error.detail };
    logger.error(
      { orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'two-factor policy failed',
    );
    return { ok: false, error: 'Something went wrong. Try again.' };
  }
}
