'use server';

// Settings > Integrations, Aircall server actions (D-351). Each re-reads the tenant context
// from the session (D-88) and calls a core service, which authorises (`api_keys:manage`, Owner
// and Admin) and validates. The API ID and token go straight to the vault through core; they are
// never logged or returned (the views carry neither). Weir's webhook in Aircall points at the
// hooks host (the same origin as HubSpot webhooks, D-238).

import {
  createAircallConnection,
  deleteAircallConnection,
  updateAircallAction,
  updateAircallConnection,
} from '@weir/core';
import { type AircallConnectionView, isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { webhookBaseUrl } from '../lib/developers/webhook-signing';
import { providerKeyDeps } from '../server/model-providers';
import { publicApiUrl } from '../server/public-api-url';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type AircallActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Field messages for the form (`name`, `apiId`, `apiToken`, `triggers`). */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'aircall-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<AircallActionResult<T>> {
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
    // Never the error's message: it may quote Aircall's answer.
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'aircall action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const actorOf = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const deps = () => ({
  vault: providerKeyDeps().vault,
  hooksBaseUrl: webhookBaseUrl({ domain: process.env.WEIR_DOMAIN, apiBaseUrl: publicApiUrl() }),
});

/** Checks the API ID and token with Aircall, creates Weir's webhook and stores both sealed. */
export async function createAircallConnectionAction(
  params: TenantParams,
  input: unknown,
): Promise<AircallActionResult<AircallConnectionView>> {
  return run('aircall create', params, (ctx) =>
    createAircallConnection(actorOf(ctx), ctx.workspace.id, input as never, deps()),
  );
}

/** Renames, replaces the credentials of, changes the events of, pauses or resumes a connection. */
export async function updateAircallConnectionAction(
  params: TenantParams,
  aircallConnectionId: unknown,
  input: unknown,
): Promise<AircallActionResult<AircallConnectionView>> {
  return run('aircall update', params, (ctx) =>
    updateAircallConnection(
      actorOf(ctx),
      ctx.workspace.id,
      str(aircallConnectionId),
      input as never,
      deps(),
    ),
  );
}

/** Removes the connection; Weir also deletes its webhook in Aircall (best effort). */
export async function deleteAircallConnectionAction(
  params: TenantParams,
  aircallConnectionId: unknown,
): Promise<AircallActionResult<{ webhookDeleted: boolean; manualWebhook: boolean }>> {
  return run('aircall delete', params, (ctx) =>
    deleteAircallConnection(actorOf(ctx), ctx.workspace.id, str(aircallConnectionId), {
      vault: providerKeyDeps().vault,
    }),
  );
}

/** Turns an action on or off, or changes its risk tier or approval (D-243 shape). */
export async function updateAircallActionAction(
  params: TenantParams,
  aircallConnectionId: unknown,
  aircallAction: unknown,
  input: unknown,
): Promise<AircallActionResult<AircallConnectionView>> {
  return run('aircall action', params, (ctx) =>
    updateAircallAction(
      actorOf(ctx),
      ctx.workspace.id,
      str(aircallConnectionId),
      str(aircallAction),
      input as never,
    ),
  );
}
