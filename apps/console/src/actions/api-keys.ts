'use server';

// Developers > API keys server actions (T7.6, FR-110, SEC-04, D-41, D-86, D-161). Each re-reads
// the tenant context from the session (D-88) and calls a core service, which authorises
// (`api_keys:manage`) and validates. The secret is returned once, by create, to the dialog that
// shows it; it is never logged.

import { type ApiKeysPage, createApiKey, getApiKeysPage, revokeApiKey } from '@weir/core';
import { type ApiKeySummary, isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type ApiKeyActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Field messages for the dialog (`name`, `scopes`, `expiresInDays`, `contractNames`). */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'api-keys-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<ApiKeyActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues)
        fields[issue.path.split('.')[0] || 'form'] ??= issue.message;
      return { ok: false, code: 'invalid', error: error.detail, fields };
    }
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'api keys action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const manager = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });

/** Keys and contract options, for refreshing the table after a change. */
export async function getApiKeysPageAction(
  params: TenantParams,
): Promise<ApiKeyActionResult<ApiKeysPage>> {
  return run('list', params, (ctx) => getApiKeysPage(manager(ctx), ctx.workspace.id));
}

/** Creates a key; the secret is in the result once and nowhere else (FR-110). */
export async function createApiKeyAction(
  params: TenantParams,
  input: unknown,
): Promise<ApiKeyActionResult<{ key: ApiKeySummary; secret: string }>> {
  return run('create', params, (ctx) =>
    createApiKey(manager(ctx), ctx.workspace.id, input as Parameters<typeof createApiKey>[2]),
  );
}

/** Revokes a key: requests using it fail with 401 from now on (FR-110). */
export async function revokeApiKeyAction(
  params: TenantParams,
  keyId: unknown,
): Promise<ApiKeyActionResult<ApiKeySummary>> {
  return run('revoke', params, (ctx) =>
    revokeApiKey(manager(ctx), ctx.workspace.id, typeof keyId === 'string' ? keyId : ''),
  );
}
