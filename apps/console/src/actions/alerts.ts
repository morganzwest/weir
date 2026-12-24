'use server';

// Profile and cover server actions (D-280, D-281, D-282, CONVENTIONS §8). Each re-reads the
// tenant context from the session (D-88) and calls a core service, which validates the input,
// authorises (a member's own preferences, devices and cover; `members:manage` to end anyone's
// cover) and runs in withTenant(). Domain errors become `{ ok: false, error }`; nothing else about
// them reaches the browser. Push endpoints and keys are never logged.

import {
  type AlertsActor,
  addPushDevice,
  endCover,
  endOwnCover,
  removePushDevice,
  saveAlertPreferences,
  saveOutOfOffice,
} from '@weir/core';
import {
  type AlertPreferences,
  type AlertPreferencesInput,
  type CoverInput,
  type CoverView,
  isWeirError,
  type PushDeviceView,
  type PushSubscriptionInput,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { pushDeviceDeps } from '../server/alerts';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type AlertsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'failed';
      error: string;
      /** Field messages of an invalid request, for example `endsOn`. */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'alerts-actions',
});

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (actor: AlertsActor) => Promise<T>,
): Promise<AlertsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  // Redirects to sign-in or answers 404 like the page itself (D-88).
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return {
      ok: true,
      value: await body({
        tenant: ctx.tenant,
        role: ctx.role,
        user: { id: ctx.user.id, name: ctx.user.name },
      }),
    };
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
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'alerts action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

/** Profile > Notifications: which alerts the member wants by email and in the browser. */
export async function saveAlertPreferencesAction(
  params: TenantParams,
  input: unknown,
): Promise<AlertsActionResult<AlertPreferences>> {
  return run('save-preferences', params, (actor) =>
    // The service parses the input with its zod schema.
    saveAlertPreferences(actor, input as AlertPreferencesInput),
  );
}

/** "Turn on browser alerts": stores this browser's push subscription for the member. */
export async function addPushDeviceAction(
  params: TenantParams,
  input: unknown,
): Promise<AlertsActionResult<PushDeviceView>> {
  return run('add-device', params, (actor) =>
    addPushDevice(actor, input as PushSubscriptionInput, pushDeviceDeps()),
  );
}

/** "Remove" a listed device, or "Turn off on this device" (by its endpoint). */
export async function removePushDeviceAction(
  params: TenantParams,
  input: unknown,
): Promise<AlertsActionResult<null>> {
  return run('remove-device', params, async (actor) => {
    await removePushDevice(actor, input);
    return null;
  });
}

/** Profile > Out of office: sets or changes the member's away days and cover. */
export async function saveOutOfOfficeAction(
  params: TenantParams,
  input: unknown,
): Promise<AlertsActionResult<CoverView>> {
  return run('save-cover', params, (actor) => saveOutOfOffice(actor, input as CoverInput));
}

/** Profile > Out of office > End cover. */
export async function endOwnCoverAction(params: TenantParams): Promise<AlertsActionResult<null>> {
  return run('end-own-cover', params, async (actor) => {
    await endOwnCover(actor);
    return null;
  });
}

/** Settings > Members > Out of office: an Owner or Admin ends someone's cover. */
export async function endCoverAction(
  params: TenantParams,
  coverId: unknown,
): Promise<AlertsActionResult<null>> {
  return run('end-cover', params, async (actor) => {
    await endCover(actor, coverId);
    return null;
  });
}
