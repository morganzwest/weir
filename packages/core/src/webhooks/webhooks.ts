// Inbound webhooks (SPEC FR-113, SEC-03, SEC-08, SEC-10, D-13, D-40, D-124, D-165): the
// Developers > Webhooks services and the plain delivery path.
//
// - Managing endpoints (Owner and Admin, `api_keys:manage`, the §2.1 secrets row as D-13 says):
//   list, create with an event name (the secret is returned once), rotate the secret (returned
//   once, the old one stops at once), disable and enable, delete (status `revoked`, never a row
//   delete: the ledger and event sources refer to it), and the recent deliveries.
// - A signed plain delivery: the body must be a JSON object and becomes the event's data, published
//   as the endpoint's event name through gateway.publish() (golden rule 2) from a `webhook` source
//   with a verified webhook principal. Replays: each distinct signed request (`{t}.{body}`) is
//   claimed once in `webhook_deliveries`, so the same signed request sent again inside the
//   five-minute tolerance is answered with the first outcome and never published twice; a re-signed
//   resend of the same body is the gateway's Idempotency duplicate (D-06 `drv:webhook` key).
// - Test delivery (D-40): the console signs the payload with the endpoint's secret and runs it
//   through the same verification and publish path, as a test event that starts only test runs
//   and does not count as received.
//
// Bodies are never logged or stored outside the event (D-95): deliveries keep sizes and IDs.

import { createHash } from 'node:crypto';
import { roleCan } from '@weir/auth/authz';
import {
  type EventId,
  findWebhookBySlug,
  newId,
  schema,
  type TenantCtx,
  type Tx,
  type WebhookCredential,
  type WebhookId,
  type WorkspaceId,
  webhookDeliveries,
  webhooks,
  withTenant,
} from '@weir/db';
import { type GatewayDeps, type PublishResult, publish, systemClock } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  Conflict,
  contractExampleBody,
  contractFieldsSchema,
  createWebhookSchema,
  type EventCheck,
  Forbidden,
  NotFound,
  parseWebhookTestPayload,
  ValidationFailed,
  WEBHOOK_COPY,
  WEBHOOK_DELIVERY_RETENTION_DAYS,
  WEBHOOK_RECENT_DELIVERIES,
  webhookSlug,
  webhookSlugCandidate,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, desc, eq, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { newWebhookSecret, signWebhookBody } from '../channels/signature';
import { authenticateWebhookDelivery, webhookSecretPurpose } from '../channels/webchat';

const { contracts, contractVersions, events, members, users } = schema;

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

export interface WebhookManager {
  tenant: TenantCtx;
  role: string;
}

/** An endpoint as the Webhooks tab shows it. Never the secret. */
export interface WebhookRow {
  id: WebhookId;
  name: string;
  slug: string;
  eventName: string;
  /** `webchat` for a web chat channel endpoint (D-124), else null. */
  channel: 'webchat' | null;
  status: 'active' | 'disabled';
  receivedCount: number;
  lastReceivedAt: string | null;
  createdAt: string;
  createdByName: string | null;
}

export type WebhookDeliveryOutcome = 'pending' | 'accepted' | 'blocked' | 'duplicate';

/** One signed delivery, without its body (D-165). */
export interface WebhookDeliveryRow {
  id: string;
  receivedAt: string;
  test: boolean;
  outcome: WebhookDeliveryOutcome;
  eventId: string | null;
  bodyBytes: number;
  /** The blocked event's reason (system copy), while the event is retained. */
  reason: string | null;
}

function authorise(manager: WebhookManager, workspaceId: WorkspaceId): void {
  if (!roleCan(manager.role, 'api_keys:manage')) throw new Forbidden(FORBIDDEN);
  if (!manager.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

const rowColumns = {
  id: webhooks.id,
  name: webhooks.name,
  slug: webhooks.slug,
  eventName: webhooks.eventName,
  channel: webhooks.channel,
  status: webhooks.status,
  receivedCount: webhooks.receivedCount,
  lastReceivedAt: webhooks.lastReceivedAt,
  createdAt: webhooks.createdAt,
  createdBy: webhooks.createdBy,
};

async function creatorNames(tx: Tx, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .selectDistinct({ id: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(inArray(members.userId, ids as never[]));
  return new Map(rows.map((row) => [row.id as string, row.name]));
}

function toRow(
  row: Awaited<ReturnType<typeof selectRows>>[number],
  names: Map<string, string>,
): WebhookRow {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    eventName: row.eventName,
    channel: row.channel ?? null,
    status: row.status === 'active' ? 'active' : 'disabled',
    receivedCount: row.receivedCount,
    lastReceivedAt: row.lastReceivedAt ?? null,
    createdAt: row.createdAt,
    createdByName: row.createdBy ? (names.get(row.createdBy) ?? null) : null,
  };
}

function selectRows(tx: Tx, workspaceId: WorkspaceId, id?: WebhookId) {
  return tx
    .select(rowColumns)
    .from(webhooks)
    .where(
      and(
        eq(webhooks.workspaceId, workspaceId),
        ne(webhooks.status, 'revoked'),
        id ? eq(webhooks.id, id) : undefined,
      ),
    )
    .orderBy(asc(webhooks.createdAt), asc(webhooks.id));
}

/** The workspace's endpoints that are not deleted, oldest first. */
export async function listWebhooks(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
): Promise<WebhookRow[]> {
  authorise(manager, workspaceId);
  return withTenant(manager.tenant, async (tx) => {
    const rows = await selectRows(tx, workspaceId);
    const names = await creatorNames(tx, [
      ...new Set(rows.flatMap((row) => (row.createdBy ? [row.createdBy] : []))),
    ]);
    return rows.map((row) => toRow(row, names));
  });
}

async function findRow(tx: Tx, workspaceId: WorkspaceId, id: string): Promise<WebhookRow> {
  if (!/^whk_[0-9a-z]{26}$/.test(id)) throw new NotFound(WEBHOOK_COPY.notFound);
  const [row] = await selectRows(tx, workspaceId, id as WebhookId);
  if (!row) throw new NotFound(WEBHOOK_COPY.notFound);
  return toRow(row, await creatorNames(tx, row.createdBy ? [row.createdBy] : []));
}

function issuesOf(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }) {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.') || 'form',
    message: issue.message,
  }));
}

/**
 * Creates a plain webhook that publishes `eventName` (FR-113). The slug comes from the name, with
 * `-2` … `-9` when taken. Returns the signing secret once; the ledger records `webhook.created`.
 */
export async function createWebhook(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  input: unknown,
  deps: { vault: Vault },
): Promise<{ webhook: WebhookRow; secret: string }> {
  authorise(manager, workspaceId);
  const parsed = createWebhookSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationFailed('The webhook could not be created.', issuesOf(parsed.error));
  }
  const { name, eventName } = parsed.data;
  const { tenant } = manager;
  const id = newId('whk');
  const secret = newWebhookSecret();
  const secretEnc = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: webhookSecretPurpose(id) },
    secret,
  );
  const base = webhookSlug(name);
  return span('webhook.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const taken = new Set(
        (
          await tx
            .select({ slug: webhooks.slug })
            .from(webhooks)
            .where(
              and(
                eq(webhooks.workspaceId, workspaceId),
                ne(webhooks.status, 'revoked'),
                sql`${webhooks.slug} like ${`${base.slice(0, 37)}%`}`,
              ),
            )
        ).map((row) => row.slug),
      );
      let slug: string | null = null;
      for (let attempt = 1; attempt <= 9 && slug === null; attempt++) {
        const candidate = webhookSlugCandidate(base, attempt);
        if (!taken.has(candidate)) slug = candidate;
      }
      if (slug === null) {
        throw new ValidationFailed('The webhook could not be created.', [
          { path: 'name', message: WEBHOOK_COPY.slugTaken },
        ]);
      }
      await tx.insert(webhooks).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name,
        slug,
        eventName,
        channel: null,
        secretEnc,
        createdBy: tenant.userId ?? null,
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'webhook.created',
        actor: tenant.actor,
        subject: { kind: 'webhook', id },
        summary: `${name} webhook created`,
        payload: { slug, eventName, channel: null },
      });
      return { webhook: await findRow(tx, workspaceId, id), secret };
    }),
  );
}

/**
 * Replaces the endpoint's signing secret (SEC-03) and returns the new one once. Deliveries signed
 * with the old secret fail with 401 from now on (D-165). Ledger `webhook.rotated`.
 */
export async function rotateWebhookSecret(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  webhookId: string,
  deps: { vault: Vault },
): Promise<{ webhook: WebhookRow; secret: string }> {
  authorise(manager, workspaceId);
  const { tenant } = manager;
  const secret = newWebhookSecret();
  return withTenant(tenant, async (tx) => {
    const current = await findRow(tx, workspaceId, webhookId);
    const secretEnc = await deps.vault.encrypt(
      { orgId: tenant.orgId, purpose: webhookSecretPurpose(current.id) },
      secret,
    );
    await tx.update(webhooks).set({ secretEnc }).where(eq(webhooks.id, current.id));
    await append(tx, tenant, {
      workspaceId,
      type: 'webhook.rotated',
      actor: tenant.actor,
      subject: { kind: 'webhook', id: current.id },
      summary: `${current.name} webhook signing secret rotated`,
      payload: { slug: current.slug },
    });
    return { webhook: current, secret };
  });
}

/**
 * Disables (senders get 404, as for an unknown address) or enables an endpoint. Ledger
 * `webhook.disabled` or `webhook.enabled`; no entry when nothing changes.
 */
export async function setWebhookEnabled(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  webhookId: string,
  enabled: boolean,
): Promise<WebhookRow> {
  authorise(manager, workspaceId);
  const { tenant } = manager;
  return withTenant(tenant, async (tx) => {
    const current = await findRow(tx, workspaceId, webhookId);
    const status = enabled ? 'active' : 'disabled';
    if (current.status === status) return current;
    await tx.update(webhooks).set({ status }).where(eq(webhooks.id, current.id));
    await append(tx, tenant, {
      workspaceId,
      type: enabled ? 'webhook.enabled' : 'webhook.disabled',
      actor: tenant.actor,
      subject: { kind: 'webhook', id: current.id },
      summary: `${current.name} webhook ${enabled ? 'enabled' : 'disabled'}`,
      payload: { slug: current.slug },
    });
    return { ...current, status };
  });
}

/**
 * Deletes an endpoint: its status becomes `revoked`, its address answers 404 and is free for a new
 * endpoint, and it leaves the list. Events it published and its ledger entries stay (D-165).
 * Ledger `webhook.revoked`.
 */
export async function deleteWebhook(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  webhookId: string,
): Promise<void> {
  authorise(manager, workspaceId);
  const { tenant } = manager;
  await withTenant(tenant, async (tx) => {
    const current = await findRow(tx, workspaceId, webhookId);
    await tx.update(webhooks).set({ status: 'revoked' }).where(eq(webhooks.id, current.id));
    await append(tx, tenant, {
      workspaceId,
      type: 'webhook.revoked',
      actor: tenant.actor,
      subject: { kind: 'webhook', id: current.id },
      summary: `${current.name} webhook deleted`,
      payload: { slug: current.slug, eventName: current.eventName },
    });
  });
}

/** The endpoint's latest signed deliveries, newest first (D-165). */
export async function listWebhookDeliveries(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  webhookId: string,
): Promise<WebhookDeliveryRow[]> {
  authorise(manager, workspaceId);
  return withTenant(manager.tenant, async (tx) => {
    const current = await findRow(tx, workspaceId, webhookId);
    const rows = await tx
      .select({
        id: webhookDeliveries.id,
        receivedAt: webhookDeliveries.receivedAt,
        test: webhookDeliveries.test,
        outcome: webhookDeliveries.outcome,
        eventId: webhookDeliveries.eventId,
        bodyBytes: webhookDeliveries.bodyBytes,
        reason: events.reason,
      })
      .from(webhookDeliveries)
      .leftJoin(
        events,
        and(
          eq(events.id, webhookDeliveries.eventId),
          eq(events.workspaceId, webhookDeliveries.workspaceId),
        ),
      )
      .where(eq(webhookDeliveries.webhookId, current.id))
      .orderBy(desc(webhookDeliveries.receivedAt), desc(webhookDeliveries.id))
      .limit(WEBHOOK_RECENT_DELIVERIES);
    return rows.map((row) => ({
      ...row,
      reason: row.outcome === 'blocked' ? (row.reason ?? null) : null,
    }));
  });
}

// ---------------------------------------------------------------------------------------------
// Delivering

/**
 * How long a delivery claim may stay `pending` before a resend of the same signed request takes
 * it over (D-169): far longer than one publish, far shorter than the five-minute tolerance.
 */
const WEBHOOK_STALE_CLAIM_MS = 60_000;

/** The outcome of a plain signed delivery, for the api's answer. */
export type WebhookDeliveryResult =
  | { kind: 'published'; result: PublishResult }
  /** The same signed request was delivered before: the first delivery's event (D-165). */
  | { kind: 'replayed'; eventId: EventId };

const sha256 = (...parts: (string | Uint8Array)[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};

function bodyObject(raw: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    value = undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationFailed(WEBHOOK_COPY.bodyNotObject, [
      { path: 'body', message: WEBHOOK_COPY.bodyNotObject },
    ]);
  }
  return value as Record<string, unknown>;
}

/**
 * Publishes a verified plain delivery (FR-113, D-165). `signedAt` is the verified signature's `t`.
 * Throws ValidationFailed when the body is not a JSON object, NotFound when the endpoint is no
 * longer active, and Conflict while the same signed request is still being published.
 */
export async function receiveWebhookDelivery(
  webhook: WebhookCredential,
  raw: Uint8Array,
  signedAt: number,
  deps: Partial<GatewayDeps> & { test?: boolean } = {},
): Promise<WebhookDeliveryResult> {
  const data = bodyObject(raw);
  const clock = deps.clock ?? systemClock;
  const test = deps.test === true;
  const digest = sha256(`${signedAt}.`, raw);
  const base: TenantCtx = {
    orgId: webhook.orgId,
    workspaceIds: [webhook.workspaceId],
    actor: { kind: 'webhook', id: webhook.id, label: 'Webhook' },
  };
  const now = clock.now();
  const claim = await withTenant(base, async (tx) => {
    const [row] = await tx
      .select({ name: webhooks.name, status: webhooks.status })
      .from(webhooks)
      .where(eq(webhooks.id, webhook.id));
    if (row?.status !== 'active') throw new NotFound('No webhook at this address.');
    await tx
      .delete(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.webhookId, webhook.id),
          lt(
            webhookDeliveries.receivedAt,
            new Date(now.getTime() - WEBHOOK_DELIVERY_RETENTION_DAYS * 86_400_000).toISOString(),
          ),
        ),
      );
    const id = newId('whd');
    const claimRow = {
      id,
      orgId: webhook.orgId,
      workspaceId: webhook.workspaceId,
      webhookId: webhook.id,
      receivedAt: now.toISOString(),
      signedAt: new Date(signedAt * 1000).toISOString(),
      digest,
      bodyBytes: raw.byteLength,
      test,
    };
    const inserted = await tx
      .insert(webhookDeliveries)
      .values(claimRow)
      .onConflictDoNothing({ target: [webhookDeliveries.webhookId, webhookDeliveries.digest] })
      .returning({ id: webhookDeliveries.id });
    if (inserted.length > 0) return { kind: 'new' as const, id, name: row.name };
    // D-169: a blocked first delivery (rate limit, budget, schema) or a claim whose outcome was
    // never recorded is taken over and published again. Re-evaluating is safe: the gateway's
    // Idempotency check (D-06) still answers an already accepted body as a duplicate.
    // The old row is replaced (the app role may update only the outcome and event ID).
    const [reclaimed] = await tx
      .delete(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.webhookId, webhook.id),
          eq(webhookDeliveries.digest, digest),
          or(
            eq(webhookDeliveries.outcome, 'blocked'),
            and(
              eq(webhookDeliveries.outcome, 'pending'),
              lt(
                webhookDeliveries.receivedAt,
                new Date(now.getTime() - WEBHOOK_STALE_CLAIM_MS).toISOString(),
              ),
            ),
          ),
        ),
      )
      .returning({ id: webhookDeliveries.id });
    if (reclaimed) {
      await tx.insert(webhookDeliveries).values(claimRow);
      return { kind: 'new' as const, id, name: row.name };
    }
    const [first] = await tx
      .select({ eventId: webhookDeliveries.eventId })
      .from(webhookDeliveries)
      .where(
        and(eq(webhookDeliveries.webhookId, webhook.id), eq(webhookDeliveries.digest, digest)),
      );
    return { kind: 'seen' as const, eventId: first?.eventId ?? null };
  });
  if (claim.kind === 'seen') {
    if (!claim.eventId) throw new Conflict(WEBHOOK_COPY.inProgress);
    return { kind: 'replayed', eventId: claim.eventId };
  }
  const tenant: TenantCtx = { ...base, actor: { ...base.actor, label: claim.name } };
  const release = () =>
    withTenant(tenant, (tx) =>
      tx.delete(webhookDeliveries).where(eq(webhookDeliveries.id, claim.id as never)),
    );
  const result = await span(
    'webhook.receive',
    { orgId: webhook.orgId, workspaceId: webhook.workspaceId, webhookId: webhook.id },
    () =>
      publish(
        tenant,
        {
          workspaceId: webhook.workspaceId,
          name: webhook.eventName,
          data,
          source: { kind: 'webhook', id: webhook.id, label: claim.name },
          principal: {
            kind: 'webhook',
            webhookId: webhook.id,
            workspaceId: webhook.workspaceId,
            signatureVerified: true,
          },
          // D-06: a re-signed resend of the same body is a duplicate. A test delivery is keyed by
          // its own signed request, so it never collides with live traffic.
          idempotencyBasis: {
            kind: 'webhook',
            bodySha256: test ? sha256('test.', digest) : sha256(raw),
          },
          ...(test ? { test: true } : {}),
        },
        { ...deps, clock },
      ),
  ).catch(async (error: unknown) => {
    // Nothing was published: free the claim so the sender may retry the same request.
    await release().catch(() => undefined);
    throw error;
  });
  const outcome: WebhookDeliveryOutcome = result.duplicateOf
    ? 'duplicate'
    : result.accepted
      ? 'accepted'
      : 'blocked';
  // A claim left `pending` by a failure here is taken over after WEBHOOK_STALE_CLAIM_MS (D-169).
  await withTenant(tenant, async (tx) => {
    await tx
      .update(webhookDeliveries)
      .set({ outcome, eventId: result.duplicateOf ?? (result.event.id as EventId) })
      .where(eq(webhookDeliveries.id, claim.id));
    if (result.accepted && !test) {
      await tx
        .update(webhooks)
        .set({
          receivedCount: sql`${webhooks.receivedCount} + 1`,
          lastReceivedAt: result.event.ts,
        })
        .where(eq(webhooks.id, webhook.id));
    }
  });
  return { kind: 'published', result };
}

// ---------------------------------------------------------------------------------------------
// Test delivery (D-40)

/**
 * The test dialog's starting payload: the required fields of the active contract with the
 * endpoint's event name (as the contract page's example), else `{}`.
 */
export async function webhookTestSample(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  webhookId: string,
): Promise<string> {
  authorise(manager, workspaceId);
  return withTenant(manager.tenant, async (tx) => {
    const current = await findRow(tx, workspaceId, webhookId);
    const [contract] = await tx
      .select({ fields: contractVersions.fields })
      .from(contracts)
      .innerJoin(
        contractVersions,
        and(
          eq(contractVersions.contractId, contracts.id),
          eq(contractVersions.version, contracts.currentVersion),
        ),
      )
      .where(
        and(
          eq(contracts.workspaceId, workspaceId),
          eq(contracts.name, current.eventName),
          eq(contracts.status, 'active'),
        ),
      );
    const fields = contract ? contractFieldsSchema.safeParse(contract.fields) : null;
    return JSON.stringify(fields?.success ? contractExampleBody(fields.data) : {}, null, 2);
  });
}

/** What the console shows after a test delivery. */
export interface WebhookTestResult {
  eventId: string;
  accepted: boolean;
  duplicate: boolean;
  checks: EventCheck[];
  reason: string | null;
  runCount: number;
}

/**
 * Signs `payload` (JSON text) with the endpoint's secret and delivers it through the same
 * verification and publish path as a sender (D-40), as a test event. Plain, active endpoints only.
 */
export async function sendWebhookTest(
  manager: WebhookManager,
  workspaceId: WorkspaceId,
  webhookId: string,
  payload: string,
  deps: { vault: Vault } & Partial<GatewayDeps>,
): Promise<WebhookTestResult> {
  authorise(manager, workspaceId);
  const parsed = parseWebhookTestPayload(payload);
  if (!parsed.ok) {
    throw new ValidationFailed('The test was not sent.', [
      { path: 'payload', message: parsed.message },
    ]);
  }
  const current = await withTenant(manager.tenant, (tx) => findRow(tx, workspaceId, webhookId));
  if (current.channel) throw new Conflict(WEBHOOK_COPY.channelTest);
  if (current.status !== 'active') throw new Conflict(WEBHOOK_COPY.notActive);
  const { vault, ...gateway } = deps;
  const clock = gateway.clock ?? systemClock;
  const now = clock.now();
  const raw = new TextEncoder().encode(payload);
  // The sealed secret is readable only through the pre-authentication lookup (D-124).
  const credential = await findWebhookBySlug(workspaceId, current.slug);
  if (credential?.id !== current.id) throw new NotFound(WEBHOOK_COPY.notFound);
  const secret = await vault.decrypt(
    { orgId: manager.tenant.orgId, purpose: webhookSecretPurpose(current.id) },
    credential.secretEnc,
  );
  const auth = await authenticateWebhookDelivery({
    workspaceId,
    slug: current.slug,
    header: signWebhookBody(secret, raw, Math.floor(now.getTime() / 1000)),
    rawBody: raw,
    now,
    vault,
  });
  if (auth.kind !== 'ok' || auth.webhook.id !== current.id) {
    throw new NotFound(WEBHOOK_COPY.notFound);
  }
  const delivered = await receiveWebhookDelivery(auth.webhook, raw, auth.signedAt, {
    ...gateway,
    clock,
    test: true,
  });
  if (delivered.kind === 'replayed') {
    return {
      eventId: delivered.eventId,
      accepted: false,
      duplicate: true,
      checks: [],
      reason: null,
      runCount: 0,
    };
  }
  const { result } = delivered;
  return {
    eventId: result.duplicateOf ?? result.event.id,
    accepted: result.accepted,
    duplicate: result.duplicateOf !== null,
    checks: result.checks,
    reason: result.event.reason ?? null,
    runCount: result.routed.runIds.length,
  };
}
