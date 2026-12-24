'use server';

// Developers > Webhooks server actions (T7.7, FR-113, SEC-03, D-13, D-40, D-165). Each re-reads the
// tenant context from the session (D-88) and calls a core service, which authorises
// (`api_keys:manage`) and validates. Secrets are returned once, by create and rotate, to the dialog
// that shows them; they and test payloads are never logged.

import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  rotateWebhookSecret,
  sendWebhookTest,
  setWebhookEnabled,
  type WebhookDeliveryRow,
  type WebhookRow,
  type WebhookTestResult,
  webhookTestSample,
} from '@weir/core';
import { isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { providerKeyDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type WebhookActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Field messages for the dialogs (`name`, `eventName`, `payload`). */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'webhooks-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

const KEYS_UNAVAILABLE =
  'The secrets store is not available right now, so nothing was changed. Try again in a moment.';

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<WebhookActionResult<T>> {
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
    const vaultDown = error instanceof Error && error.name === 'VaultError';
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'webhooks action failed',
    );
    return {
      ok: false,
      code: 'failed',
      error: vaultDown ? KEYS_UNAVAILABLE : 'Something went wrong. Try again in a moment.',
    };
  }
}

const manager = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });
const idOf = (value: unknown) => (typeof value === 'string' ? value : '');

export async function listWebhooksAction(
  params: TenantParams,
): Promise<WebhookActionResult<WebhookRow[]>> {
  return run('list', params, (ctx) => listWebhooks(manager(ctx), ctx.workspace.id));
}

/** Creates an endpoint; the signing secret is in the result once and nowhere else (FR-113). */
export async function createWebhookAction(
  params: TenantParams,
  input: unknown,
): Promise<WebhookActionResult<{ webhook: WebhookRow; secret: string }>> {
  return run('create', params, (ctx) =>
    createWebhook(manager(ctx), ctx.workspace.id, input, { vault: providerKeyDeps().vault }),
  );
}

/** Replaces the signing secret; the old one fails with 401 from now on. */
export async function rotateWebhookAction(
  params: TenantParams,
  webhookId: unknown,
): Promise<WebhookActionResult<{ webhook: WebhookRow; secret: string }>> {
  return run('rotate', params, (ctx) =>
    rotateWebhookSecret(manager(ctx), ctx.workspace.id, idOf(webhookId), {
      vault: providerKeyDeps().vault,
    }),
  );
}

export async function setWebhookEnabledAction(
  params: TenantParams,
  webhookId: unknown,
  enabled: unknown,
): Promise<WebhookActionResult<WebhookRow>> {
  return run('toggle', params, (ctx) =>
    setWebhookEnabled(manager(ctx), ctx.workspace.id, idOf(webhookId), enabled === true),
  );
}

export async function deleteWebhookAction(
  params: TenantParams,
  webhookId: unknown,
): Promise<WebhookActionResult<null>> {
  return run('delete', params, async (ctx) => {
    await deleteWebhook(manager(ctx), ctx.workspace.id, idOf(webhookId));
    return null;
  });
}

export async function listWebhookDeliveriesAction(
  params: TenantParams,
  webhookId: unknown,
): Promise<WebhookActionResult<WebhookDeliveryRow[]>> {
  return run('deliveries', params, (ctx) =>
    listWebhookDeliveries(manager(ctx), ctx.workspace.id, idOf(webhookId)),
  );
}

export async function webhookTestSampleAction(
  params: TenantParams,
  webhookId: unknown,
): Promise<WebhookActionResult<string>> {
  return run('sample', params, (ctx) =>
    webhookTestSample(manager(ctx), ctx.workspace.id, idOf(webhookId)),
  );
}

/** Signs the payload and sends it through the real delivery path as a test event (D-40). */
export async function sendWebhookTestAction(
  params: TenantParams,
  webhookId: unknown,
  payload: unknown,
): Promise<WebhookActionResult<WebhookTestResult>> {
  return run('test', params, (ctx) =>
    sendWebhookTest(
      manager(ctx),
      ctx.workspace.id,
      idOf(webhookId),
      typeof payload === 'string' ? payload : '',
      { vault: providerKeyDeps().vault },
    ),
  );
}
