// Stripe connections (D-350): a workspace connects a Stripe account with a restricted key. Weir
// creates its own webhook endpoint in the account for the chosen events, so Stripe calls
// POST /v1/hooks/stripe/{connectionId} and each event becomes a Weir event published through
// gateway.publish() (golden rule 2) with the connection as the verified principal and Stripe's
// event ID as the idempotency key, so an event Stripe delivers twice is published once.
//
// Managing needs Owner or Admin (`api_keys:manage`) and writes the ledger in the same transaction
// (golden rule 3): settings only, never the key or a value. The key and the endpoint's signing
// secret are sealed by the vault (golden rule 6), never returned or logged; only the key's last
// four characters are kept in clear. Calls to Stripe happen outside database transactions.
//
// An admin may instead add the endpoint in Stripe and paste its signing secret (D-353): then
// `endpoint_id` is null, and changing events or pausing is theirs to do in Stripe too.

import { randomUUID } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  isId,
  newId,
  type OrgId,
  type StripeConnectionId,
  schema,
  stripeConnections,
  stripeWebhookTenant,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type GatewayDeps, publish, resolveIdempotencyKey } from '@weir/gateway';
import {
  createStripeWebhookEndpoint,
  deleteStripeWebhookEndpoint,
  type FetchLike,
  inspectStripeKey,
  parseStripeEvent,
  StripeError,
  type StripeOptions,
  type StripeSignatureCheck,
  stripeEventToWeir,
  updateStripeWebhookEndpoint,
  verifyStripeSignature,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  Conflict,
  type CreateStripeConnectionInput,
  createStripeConnectionSchema,
  isStripeWeirEvent,
  NotFound,
  STRIPE_COPY,
  STRIPE_EVENT_STREAM,
  type StripeConnectionView,
  type StripeMode,
  stripeEventTypesFor,
  stripeKeyPurpose,
  stripeModeOf,
  stripeSourceLabel,
  stripeWebhookPath,
  stripeWebhookSecretPurpose,
  type UpdateStripeConnectionInput,
  updateStripeConnectionSchema,
  ValidationFailed,
  WeirError,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import type { IntegrationActor } from './actor';
import { deprecateStripeActionContracts } from './stripe-actions';
import { stripeViewOf, stripeWorkspaceViews } from './stripe-view';

const { events } = schema;

const WEBHOOK_ACTOR = { kind: 'system', id: 'stripe.webhook', label: 'Stripe webhook' } as const;

export interface StripeDeps {
  /** Seals and opens the key and the signing secret (SEC-03). */
  vault: Vault;
  /**
   * The public origin Stripe calls (the hooks host, or the public api), without a trailing
   * slash; the endpoint URL is this plus `/v1/hooks/stripe/<id>`.
   */
  hooksBaseUrl: string;
  /** Tests only: a fake Stripe. */
  fetch?: FetchLike;
  baseUrl?: string;
}

function assertAccess(actor: IntegrationActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function assertConnectionId(id: string): asserts id is StripeConnectionId {
  if (!isId('stc', id)) throw new NotFound(STRIPE_COPY.notFound);
}

const optionsOf = (deps: Pick<StripeDeps, 'fetch' | 'baseUrl'>): StripeOptions => ({
  ...(deps.fetch ? { fetch: deps.fetch } : {}),
  ...(deps.baseUrl ? { baseUrl: deps.baseUrl } : {}),
});

const sealKey = (vault: Vault, orgId: string, id: string, key: string) =>
  vault.encrypt({ orgId: orgId as OrgId, purpose: stripeKeyPurpose(id) }, key);

const openKey = (vault: Vault, orgId: string, id: string, sealed: string) =>
  vault.decrypt({ orgId: orgId as OrgId, purpose: stripeKeyPurpose(id) }, sealed);

const sealSecret = (vault: Vault, orgId: string, id: string, secret: string) =>
  vault.encrypt({ orgId: orgId as OrgId, purpose: stripeWebhookSecretPurpose(id) }, secret);

const hintOf = (key: string) => key.slice(-4);

/** The endpoint URL Stripe calls for a connection. */
export const stripeWebhookUrl = (hooksBaseUrl: string, connectionId: string): string =>
  `${hooksBaseUrl.replace(/\/+$/, '')}${stripeWebhookPath(connectionId)}`;

/** What a person sees when Stripe refuses or cannot be reached (never Stripe's words). */
function stripeProblem(error: unknown, stage: 'key' | 'endpoint'): ValidationFailed {
  const keyField = (message: string) => new ValidationFailed(message, [{ path: 'key', message }]);
  const form = (message: string) => new ValidationFailed(message, [{ path: 'form', message }]);
  if (error instanceof StripeError) {
    switch (error.code) {
      case 'unauthorized':
        return keyField(STRIPE_COPY.keyRefused);
      case 'permission':
        return keyField(STRIPE_COPY.webhookPermission);
      case 'rate_limited':
        return form(STRIPE_COPY.rateLimited);
      case 'refused':
        if (stage === 'endpoint' && error.stripeCode === 'url_invalid') {
          return form(STRIPE_COPY.urlRefused);
        }
        return stage === 'endpoint'
          ? form(STRIPE_COPY.urlRefused)
          : keyField(STRIPE_COPY.keyRefused);
      default:
        return form(STRIPE_COPY.unreachable);
    }
  }
  return form(STRIPE_COPY.unreachable);
}

/** The workspace's Stripe connections, oldest first. */
export async function listStripeConnections(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
): Promise<StripeConnectionView[]> {
  assertAccess(actor, workspaceId);
  return withTenant(actor.tenant, (tx) => stripeWorkspaceViews(tx, workspaceId));
}

/**
 * Connects a Stripe account: checks the key, creates Weir's webhook endpoint for the chosen
 * events, and stores both sealed. A failure after the endpoint was made deletes it again.
 */
export async function createStripeConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: CreateStripeConnectionInput,
  deps: StripeDeps,
): Promise<StripeConnectionView> {
  assertAccess(actor, workspaceId);
  const parsed = parseInput(
    createStripeConnectionSchema,
    input,
    'The Stripe account could not be connected. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const options = optionsOf(deps);
  const id = newId('stc');
  const mode = stripeModeOf(parsed.key);

  let accountId: string | null;
  try {
    ({ accountId } = await inspectStripeKey(parsed.key, options));
  } catch (error) {
    throw stripeProblem(error, 'key');
  }
  if (accountId) {
    const [taken] = await withTenant(tenant, (tx) =>
      tx
        .select({ id: stripeConnections.id })
        .from(stripeConnections)
        .where(
          and(
            eq(stripeConnections.workspaceId, workspaceId),
            eq(stripeConnections.accountId, accountId as string),
          ),
        ),
    );
    if (taken) throw new Conflict('This Stripe account is already connected to this workspace.');
  }

  // `manual`: the admin adds the endpoint in Stripe once the connection (and so its address)
  // exists, then pastes its signing secret (D-353).
  const endpoint =
    parsed.webhook === 'manual'
      ? null
      : await createEndpoint(
          parsed.key,
          id,
          parsed.name,
          parsed.events,
          `weir-endpoint-${id}`,
          deps,
        );

  try {
    const [keyEnc, webhookSecretEnc] = await Promise.all([
      sealKey(deps.vault, tenant.orgId, id, parsed.key),
      endpoint ? sealSecret(deps.vault, tenant.orgId, id, endpoint.secret) : null,
    ]);
    return await span('stripe_connection.create', { orgId: tenant.orgId, workspaceId }, () =>
      withTenant(tenant, async (tx) => {
        await tx.insert(stripeConnections).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name: parsed.name,
          mode,
          accountId,
          keyEnc,
          keyHint: hintOf(parsed.key),
          events: parsed.events,
          endpointId: endpoint?.id ?? null,
          webhookSecretEnc,
          createdBy: tenant.userId ?? null,
        });
        await append(tx, tenant, {
          workspaceId,
          type: 'integration.connected',
          actor: tenant.actor,
          subject: { kind: 'stripe_connection', id },
          summary: `Stripe account “${parsed.name}” connected`,
          payload: {
            kind: 'stripe',
            mode,
            ...(accountId ? { accountId } : {}),
            ...(endpoint ? { endpointId: endpoint.id } : {}),
            webhookSetup: endpoint ? 'weir' : 'none',
            events: parsed.events,
          },
        });
        return stripeViewOf(tx, workspaceId, id);
      }),
    );
  } catch (error) {
    // Nothing was stored: take the endpoint away again so Stripe does not call a missing URL.
    if (endpoint) {
      await deleteStripeWebhookEndpoint(parsed.key, endpoint.id, options).catch(() => undefined);
    }
    throw error;
  }
}

/** Creates Weir's endpoint for `events`; a refusal becomes the form's problem. */
async function createEndpoint(
  key: string,
  id: string,
  name: string,
  events: readonly string[],
  idempotencyKey: string,
  deps: StripeDeps,
): Promise<{ id: string; secret: string }> {
  try {
    return await createStripeWebhookEndpoint(
      key,
      {
        url: stripeWebhookUrl(deps.hooksBaseUrl, id),
        eventTypes: stripeEventTypesFor(events.filter(isStripeWeirEvent)),
        description: `Weir · ${name}`,
        connectionId: id,
        idempotencyKey,
      },
      optionsOf(deps),
    );
  } catch (error) {
    throw stripeProblem(error, 'endpoint');
  }
}

/** The current row with its key opened, for changes that call Stripe. */
async function currentWithKey(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: StripeConnectionId,
  vault: Vault,
) {
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select({
        name: stripeConnections.name,
        mode: stripeConnections.mode,
        accountId: stripeConnections.accountId,
        keyEnc: stripeConnections.keyEnc,
        events: stripeConnections.events,
        status: stripeConnections.status,
        endpointId: stripeConnections.endpointId,
        hasSecret: sql<boolean>`${stripeConnections.webhookSecretEnc} is not null`,
      })
      .from(stripeConnections)
      .where(
        and(eq(stripeConnections.id, connectionId), eq(stripeConnections.workspaceId, workspaceId)),
      ),
  );
  if (!row) throw new NotFound(STRIPE_COPY.notFound);
  const key = await openKey(vault, tenant.orgId, connectionId, row.keyEnc);
  return { ...row, key };
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));

/**
 * Renames a connection, replaces its key (same mode, same account when known), changes its events
 * (the endpoint's subscriptions in Stripe) or pauses and resumes it (the endpoint is disabled in
 * Stripe while paused, so Stripe stops sending; actions keep working).
 */
export async function updateStripeConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  input: UpdateStripeConnectionInput,
  deps: StripeDeps,
): Promise<StripeConnectionView> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  const parsed = parseInput(
    updateStripeConnectionSchema,
    input,
    'The Stripe connection could not be changed. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const options = optionsOf(deps);
  const current = await currentWithKey(tenant, workspaceId, connectionId, deps.vault);

  let newKey: { key: string; keyEnc: string; accountId: string | null } | null = null;
  if (parsed.key !== undefined && parsed.key !== current.key) {
    if (stripeModeOf(parsed.key) !== (current.mode as StripeMode)) {
      throw new ValidationFailed(STRIPE_COPY.keyMode(current.mode as StripeMode), [
        { path: 'key', message: STRIPE_COPY.keyMode(current.mode as StripeMode) },
      ]);
    }
    let accountId: string | null;
    try {
      ({ accountId } = await inspectStripeKey(parsed.key, options));
    } catch (error) {
      throw stripeProblem(error, 'key');
    }
    if (current.accountId && accountId && accountId !== current.accountId) {
      const message = 'That key belongs to another Stripe account. Connect it as a new account.';
      throw new ValidationFailed(message, [{ path: 'key', message }]);
    }
    newKey = {
      key: parsed.key,
      keyEnc: await sealKey(deps.vault, tenant.orgId, connectionId, parsed.key),
      accountId: accountId ?? current.accountId,
    };
  }
  const key = newKey?.key ?? current.key;
  const eventsChanged = parsed.events !== undefined && !sameSet(parsed.events, current.events);
  const statusChanged = parsed.status !== undefined && parsed.status !== current.status;
  const events = eventsChanged && parsed.events ? parsed.events : current.events;
  const status = statusChanged && parsed.status ? parsed.status : current.status;
  const name = parsed.name ?? current.name;

  // The webhook: Weir's endpoint again, or one the admin added in Stripe (D-353). Either replaces
  // Weir's current endpoint, so Stripe never sends one event twice.
  let webhook: { endpointId: string | null; webhookSecretEnc: string } | null = null;
  if (parsed.createEndpoint || parsed.webhookSecret !== undefined) {
    if (current.endpointId) {
      await deleteStripeWebhookEndpoint(key, current.endpointId, options).catch(() => undefined);
    }
    if (parsed.createEndpoint) {
      const endpoint = await createEndpoint(
        key,
        connectionId,
        name,
        events,
        `weir-endpoint-${connectionId}-${randomUUID()}`,
        deps,
      );
      if (status === 'paused') {
        await updateStripeWebhookEndpoint(key, endpoint.id, { disabled: true }, options).catch(
          () => undefined,
        );
      }
      webhook = {
        endpointId: endpoint.id,
        webhookSecretEnc: await sealSecret(deps.vault, tenant.orgId, connectionId, endpoint.secret),
      };
    } else if (parsed.webhookSecret !== undefined) {
      webhook = {
        endpointId: null,
        webhookSecretEnc: await sealSecret(
          deps.vault,
          tenant.orgId,
          connectionId,
          parsed.webhookSecret,
        ),
      };
    }
  }

  // Weir's own endpoint follows the events and pauses; one the admin added is theirs to change.
  if ((eventsChanged || statusChanged) && current.endpointId && !webhook) {
    try {
      await updateStripeWebhookEndpoint(
        key,
        current.endpointId,
        {
          ...(eventsChanged && parsed.events
            ? { eventTypes: stripeEventTypesFor(parsed.events) }
            : {}),
          ...(statusChanged ? { disabled: parsed.status === 'paused' } : {}),
        },
        options,
      );
    } catch (error) {
      throw stripeProblem(error, 'key');
    }
  }

  const changes = {
    ...(parsed.name !== undefined && parsed.name !== current.name ? { name: parsed.name } : {}),
    ...(newKey
      ? { keyEnc: newKey.keyEnc, keyHint: hintOf(newKey.key), accountId: newKey.accountId }
      : {}),
    ...(eventsChanged && parsed.events ? { events: parsed.events } : {}),
    ...(statusChanged && parsed.status ? { status: parsed.status, lastError: null } : {}),
    ...(webhook ? { ...webhook, lastError: null } : {}),
  };
  const changed = Object.keys(changes)
    .filter(
      (k) => k !== 'keyHint' && k !== 'accountId' && k !== 'lastError' && k !== 'webhookSecretEnc',
    )
    .map((k) => (k === 'keyEnc' ? 'key' : k === 'endpointId' ? 'webhook' : k));
  return withTenant(tenant, async (tx) => {
    if (changed.length === 0) return stripeViewOf(tx, workspaceId, connectionId);
    await tx.update(stripeConnections).set(changes).where(eq(stripeConnections.id, connectionId));
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.updated',
      actor: tenant.actor,
      subject: { kind: 'stripe_connection', id: connectionId },
      summary: statusChanged
        ? `Stripe account “${name}” ${parsed.status === 'paused' ? 'paused' : 'resumed'}`
        : `Stripe account “${name}” changed`,
      payload: {
        kind: 'stripe',
        changed,
        ...(eventsChanged && parsed.events ? { events: parsed.events } : {}),
        ...(webhook
          ? {
              webhookSetup: webhook.endpointId ? 'weir' : 'manual',
              ...(webhook.endpointId ? { endpointId: webhook.endpointId } : {}),
            }
          : {}),
      },
    });
    return stripeViewOf(tx, workspaceId, connectionId);
  });
}

/**
 * Disconnects a Stripe account: deletes Weir's webhook endpoint in Stripe, deprecates the
 * contracts of its actions (never deleted, D-171) and removes the connection. When Stripe cannot
 * delete the endpoint the connection is still removed, and `endpointRemoved` is false so the
 * console can say to delete it in Stripe.
 */
export async function deleteStripeConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  deps: Pick<StripeDeps, 'vault' | 'fetch' | 'baseUrl'>,
): Promise<{ endpointRemoved: boolean; manualEndpoint: boolean }> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  const { tenant } = actor;
  let endpointRemoved = true;
  let current: Awaited<ReturnType<typeof currentWithKey>> | null = null;
  try {
    current = await currentWithKey(tenant, workspaceId, connectionId, deps.vault);
  } catch (error) {
    if (error instanceof NotFound) throw error;
    // A key that cannot be opened still lets the connection go.
    endpointRemoved = false;
  }
  // An endpoint the admin added is theirs to delete in Stripe.
  const manualEndpoint = current !== null && current.endpointId === null && current.hasSecret;
  if (current?.endpointId) {
    try {
      await deleteStripeWebhookEndpoint(current.key, current.endpointId, optionsOf(deps));
    } catch {
      endpointRemoved = false;
    }
  } else if (current) {
    endpointRemoved = !manualEndpoint;
  }
  await withTenant(tenant, async (tx) => {
    const deprecated = await deprecateStripeActionContracts(tx, tenant, workspaceId, connectionId);
    const [row] = await tx
      .delete(stripeConnections)
      .where(
        and(eq(stripeConnections.id, connectionId), eq(stripeConnections.workspaceId, workspaceId)),
      )
      .returning({ name: stripeConnections.name, endpointId: stripeConnections.endpointId });
    if (!row) throw new NotFound(STRIPE_COPY.notFound);
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.disconnected',
      actor: tenant.actor,
      subject: { kind: 'stripe_connection', id: connectionId },
      summary: `Stripe account “${row.name}” disconnected`,
      payload: {
        kind: 'stripe',
        ...(row.endpointId ? { endpointId: row.endpointId } : {}),
        endpointRemoved,
        contractsDeprecated: deprecated,
      },
    });
  });
  return { endpointRemoved, manualEndpoint };
}

// ---------------------------------------------------------------------------------------------
// Webhook calls

export interface StripeWebhookInput {
  connectionId: string;
  rawBody: Uint8Array;
  /** The `Stripe-Signature` header. */
  signature: string | undefined;
  now: Date;
  vault: Vault;
  /** Gateway overrides (tests). */
  gateway?: Partial<GatewayDeps>;
}

export type StripeWebhookResult =
  /** An unknown connection (the same answer for any ID, so IDs cannot be probed). */
  | { kind: 'not_found' }
  | { kind: 'unauthorized'; reason: Exclude<StripeSignatureCheck, 'ok'> }
  /** A signed body that is not a Stripe event. */
  | { kind: 'invalid' }
  /** Nothing published: the connection is paused, or the event is not one it publishes. */
  | { kind: 'ignored'; reason: 'paused' | 'not_subscribed' | 'unreadable' }
  | { kind: 'accepted'; eventId: string; duplicate: boolean }
  /** The gateway refused the event (a guardrail, for example): Stripe should not retry. */
  | { kind: 'refused'; eventId: string | null }
  /** The workspace is over its rate limit: Stripe retries a non-2xx answer later. */
  | { kind: 'rate_limited'; retryAfterSeconds: number };

/**
 * Verifies one Stripe webhook call with the connection's signing secret and publishes the Weir
 * event it maps to. Throws only for transient failures (the api answers 5xx and Stripe retries).
 */
export async function receiveStripeWebhook(
  input: StripeWebhookInput,
): Promise<StripeWebhookResult> {
  const found = await stripeWebhookTenant(input.connectionId);
  if (!found) return { kind: 'not_found' };
  const tenant: TenantCtx = {
    orgId: found.orgId,
    workspaceIds: [found.workspaceId],
    actor: WEBHOOK_ACTOR,
  };
  const row = await withTenant(tenant, (tx) =>
    tx
      .select({
        name: stripeConnections.name,
        status: stripeConnections.status,
        events: stripeConnections.events,
        secretEnc: stripeConnections.webhookSecretEnc,
      })
      .from(stripeConnections)
      .where(eq(stripeConnections.id, found.connectionId))
      .then((rows) => rows[0]),
  );
  // No secret yet (the admin has not pasted it): the same answer as an unknown connection.
  if (!row?.secretEnc) return { kind: 'not_found' };
  const secret = await input.vault.decrypt(
    { orgId: found.orgId, purpose: stripeWebhookSecretPurpose(found.connectionId) },
    row.secretEnc,
  );
  const check = verifyStripeSignature({
    secret,
    header: input.signature,
    body: input.rawBody,
    now: input.now,
  });
  if (check !== 'ok') return { kind: 'unauthorized', reason: check };
  const event = parseStripeEvent(input.rawBody);
  if (!event) return { kind: 'invalid' };
  if (row.status !== 'active') return { kind: 'ignored', reason: 'paused' };
  const mapped = stripeEventToWeir(event);
  if (mapped.kind === 'ignored') return { kind: 'ignored', reason: 'not_subscribed' };
  if (!row.events.includes(mapped.name)) return { kind: 'ignored', reason: 'not_subscribed' };
  if (mapped.kind === 'unreadable') return { kind: 'ignored', reason: 'unreadable' };

  return span(
    'stripe.webhook',
    {
      orgId: found.orgId,
      workspaceId: found.workspaceId,
      'weir.stripe_connection_id': found.connectionId,
      'weir.event_name': mapped.name,
    },
    async () => {
      await withTenant(tenant, (tx) =>
        tx
          .update(stripeConnections)
          .set({ lastEventAt: input.now.toISOString() })
          .where(eq(stripeConnections.id, found.connectionId)),
      );
      const source = {
        kind: 'channel',
        id: found.connectionId,
        label: stripeSourceLabel(row.name),
      } as const;
      const basis = {
        kind: 'channel',
        conversationId: STRIPE_EVENT_STREAM,
        clientMessageId: event.id,
      } as const;
      // An event Stripe delivers again answers with the first Weir event.
      const key = resolveIdempotencyKey({ source, basis, explicitKey: undefined, replay: false });
      if (key) {
        const [first] = await withTenant(tenant, (tx) =>
          tx
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.workspaceId, found.workspaceId),
                eq(events.status, 'accepted'),
                eq(events.idempotencyKey, key),
              ),
            )
            .limit(1),
        );
        if (first) return { kind: 'accepted', eventId: first.id, duplicate: true } as const;
      }
      try {
        const result = await publish(
          {
            orgId: found.orgId,
            workspaceIds: [found.workspaceId],
            actor: { kind: 'integration', id: found.connectionId, label: row.name },
          },
          {
            workspaceId: found.workspaceId,
            name: mapped.name,
            data: mapped.data as unknown as Record<string, unknown>,
            source,
            principal: {
              kind: 'integration',
              integration: 'stripe',
              connectionId: found.connectionId,
              workspaceId: found.workspaceId,
            },
            idempotencyBasis: basis,
          },
          { ...input.gateway, clock: input.gateway?.clock ?? { now: () => input.now } },
        );
        if (result.accepted) {
          return { kind: 'accepted', eventId: result.event.id, duplicate: false } as const;
        }
        if (result.duplicateOf) {
          return { kind: 'accepted', eventId: result.duplicateOf, duplicate: true } as const;
        }
        const failed = result.checks.find((c) => c.ok === false);
        const retryAfter = result.rateLimit?.retryAfterSeconds;
        if (failed?.k === 'Rate limit' && typeof retryAfter === 'number') {
          return {
            kind: 'rate_limited',
            retryAfterSeconds: Math.max(1, Math.ceil(retryAfter)),
          } as const;
        }
        return { kind: 'refused', eventId: result.event.id } as const;
      } catch (error) {
        // Input that cannot form an event, or an archived workspace: Stripe should not retry.
        if (error instanceof WeirError && error.httpStatus < 500) {
          return { kind: 'refused', eventId: null } as const;
        }
        throw error;
      }
    },
  );
}
