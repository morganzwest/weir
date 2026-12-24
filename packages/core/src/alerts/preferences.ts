// Profile > Notifications (D-281, D-282): which approval alerts a person wants by email and in the
// browser, and the browsers (devices) they turned alerts on in. Everything is the signed-in
// person's own, in their organisation: RLS lets only them write their preferences and add a
// device, and the services never read or change anyone else's.
//
// A browser subscription (its endpoint and keys) is sealed by the vault and never returned or
// logged; the page sees the device's name, the push service's host and when it last got an alert.

import { createHash } from 'node:crypto';
import {
  isId,
  newId,
  type PushSubscriptionId,
  schema,
  type TenantCtx,
  type UserId,
  withTenant,
} from '@weir/db';
import {
  type AlertPreferences,
  type AlertPreferencesInput,
  alertPreferencesSchema,
  Forbidden,
  NotFound,
  PUSH_COPY,
  PUSH_LIMITS,
  type PushDeviceView,
  type PushSubscriptionInput,
  parsePushEndpoint,
  pushSubscriptionInputSchema,
  pushSubscriptionSecretPurpose,
  readAlertPreferences,
  removePushDeviceSchema,
  ValidationFailed,
  vapidKeysFromEnv,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, count, eq } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import type { AlertsActor } from './covers';

const { alertPreferences, pushSubscriptions } = schema;

export interface AlertSettingsView {
  preferences: AlertPreferences;
  devices: PushDeviceView[];
  /** The VAPID public key browsers subscribe with; null hides browser alerts (D-282). */
  pushKey: string | null;
}

export interface AlertSettingsDeps {
  /** Defaults to process.env (WEIR_VAPID_PUBLIC_KEY, WEIR_VAPID_PRIVATE_KEY). */
  env?: Record<string, string | undefined>;
}

export interface PushDeviceDeps extends AlertSettingsDeps {
  /** Seals the subscription (SEC-03). */
  vault: Vault;
}

/** The person's own tenant context: their user ID drives the per-member RLS policies. */
function personContext(actor: AlertsActor): { ctx: TenantCtx; userId: UserId } {
  const userId = actor.user.id;
  if (!isId('usr', userId)) throw new Forbidden('Only a signed-in member has alert settings.');
  return { ctx: { ...actor.tenant, userId }, userId };
}

/** sha256 hex of a push endpoint: finds a device again without opening the sealed rows. */
const pushEndpointHash = (endpoint: string) =>
  createHash('sha256').update(endpoint.trim(), 'utf8').digest('hex');

const deviceColumns = {
  id: pushSubscriptions.id,
  deviceLabel: pushSubscriptions.deviceLabel,
  endpointHost: pushSubscriptions.endpointHost,
  createdAt: pushSubscriptions.createdAt,
  lastDeliveredAt: pushSubscriptions.lastDeliveredAt,
  lastError: pushSubscriptions.lastError,
};

/** Profile > Notifications: the person's choices, devices and whether browser alerts exist. */
export async function getAlertSettings(
  actor: AlertsActor,
  deps: AlertSettingsDeps = {},
): Promise<AlertSettingsView> {
  const { ctx, userId } = personContext(actor);
  const vapid = vapidKeysFromEnv(deps.env ?? process.env);
  return span('alerts.settings', { orgId: ctx.orgId }, () =>
    withTenant(ctx, async (tx) => {
      const [saved] = await tx
        .select({ emailKinds: alertPreferences.emailKinds, pushKinds: alertPreferences.pushKinds })
        .from(alertPreferences)
        .where(and(eq(alertPreferences.orgId, ctx.orgId), eq(alertPreferences.userId, userId)));
      const devices = await tx
        .select(deviceColumns)
        .from(pushSubscriptions)
        .where(and(eq(pushSubscriptions.orgId, ctx.orgId), eq(pushSubscriptions.userId, userId)))
        .orderBy(asc(pushSubscriptions.createdAt), asc(pushSubscriptions.id));
      return {
        preferences: readAlertPreferences(saved),
        devices,
        pushKey: vapid?.publicKey ?? null,
      };
    }),
  );
}

/** Saves the person's email and browser choices (replacing them). */
export async function saveAlertPreferences(
  actor: AlertsActor,
  input: AlertPreferencesInput,
): Promise<AlertPreferences> {
  const { ctx, userId } = personContext(actor);
  const parsed = parseInput(alertPreferencesSchema, input, 'Choose from the listed alerts.');
  return span('alerts.save_preferences', { orgId: ctx.orgId }, () =>
    withTenant(ctx, async (tx) => {
      await tx
        .insert(alertPreferences)
        .values({
          id: newId('alp'),
          orgId: ctx.orgId,
          userId,
          emailKinds: parsed.email,
          pushKinds: parsed.push,
        })
        .onConflictDoUpdate({
          target: [alertPreferences.orgId, alertPreferences.userId],
          set: { emailKinds: parsed.email, pushKinds: parsed.push },
        });
      return { email: parsed.email, push: parsed.push };
    }),
  );
}

/**
 * "Turn on browser alerts": stores this browser's subscription for the person (or refreshes it
 * when the browser is already known). ValidationFailed for a push service Weir does not call or
 * more than PUSH_LIMITS.devicesMax devices.
 */
export async function addPushDevice(
  actor: AlertsActor,
  input: PushSubscriptionInput,
  deps: PushDeviceDeps,
): Promise<PushDeviceView> {
  const { ctx, userId } = personContext(actor);
  if (!vapidKeysFromEnv(deps.env ?? process.env)) {
    throw new ValidationFailed(PUSH_COPY.unavailable, []);
  }
  const parsed = parseInput(pushSubscriptionInputSchema, input, PUSH_COPY.keys);
  const url = parsePushEndpoint(parsed.endpoint);
  if (!url)
    throw new ValidationFailed(PUSH_COPY.endpoint, [
      { path: 'endpoint', message: PUSH_COPY.endpoint },
    ]);
  const endpointHash = pushEndpointHash(parsed.endpoint);
  const where = and(
    eq(pushSubscriptions.orgId, ctx.orgId),
    eq(pushSubscriptions.userId, userId),
    eq(pushSubscriptions.endpointHash, endpointHash),
  );
  return span('alerts.add_device', { orgId: ctx.orgId }, async () => {
    const [known] = await withTenant(ctx, (tx) =>
      tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(where),
    );
    const id: PushSubscriptionId = known?.id ?? newId('psh');
    const sealed = await deps.vault.encrypt(
      { orgId: ctx.orgId, purpose: pushSubscriptionSecretPurpose(id) },
      JSON.stringify({ endpoint: parsed.endpoint, ...parsed.keys }),
    );
    return withTenant(ctx, async (tx) => {
      const values = {
        subscriptionEnc: sealed,
        endpointHost: url.hostname.toLowerCase(),
        deviceLabel: parsed.deviceLabel,
        lastError: null,
      };
      if (known) {
        await tx.update(pushSubscriptions).set(values).where(eq(pushSubscriptions.id, id));
      } else {
        const [devices] = await tx
          .select({ n: count() })
          .from(pushSubscriptions)
          .where(and(eq(pushSubscriptions.orgId, ctx.orgId), eq(pushSubscriptions.userId, userId)));
        if ((devices?.n ?? 0) >= PUSH_LIMITS.devicesMax) {
          throw new ValidationFailed(PUSH_COPY.tooMany, []);
        }
        await tx
          .insert(pushSubscriptions)
          .values({ id, orgId: ctx.orgId, userId, endpointHash, ...values });
      }
      const [row] = await tx
        .select(deviceColumns)
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.id, id));
      if (!row) throw new NotFound(PUSH_COPY.notFound);
      return row;
    });
  });
}

/** "Remove" (by ID) or "Turn off on this device" (by endpoint): deletes one of the person's devices. */
export async function removePushDevice(actor: AlertsActor, input: unknown): Promise<void> {
  const { ctx, userId } = personContext(actor);
  const parsed = parseInput(removePushDeviceSchema, input, PUSH_COPY.notFound);
  const which =
    'id' in parsed
      ? eq(pushSubscriptions.id, parsed.id as PushSubscriptionId)
      : eq(pushSubscriptions.endpointHash, pushEndpointHash(parsed.endpoint));
  await span('alerts.remove_device', { orgId: ctx.orgId }, async () => {
    const removed = await withTenant(ctx, (tx) =>
      tx
        .delete(pushSubscriptions)
        .where(
          and(eq(pushSubscriptions.orgId, ctx.orgId), eq(pushSubscriptions.userId, userId), which),
        )
        .returning({ id: pushSubscriptions.id }),
    );
    // Turning off a browser Weir no longer knows is already done; an unknown ID is not found.
    if (removed.length === 0 && 'id' in parsed) throw new NotFound(PUSH_COPY.notFound);
  });
}
