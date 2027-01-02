// The `handoff.deliver` worker (D-275, D-276): what a hand-off does outside Weir, after the
// transaction that raised it committed.
//
// - `guest`: the one fixed line to the guest, through the conversation's channel (web chat or
//   HubSpot) with the side-effect key `handoff:<id>`, so a repeated job sends it once;
// - `hubspot`: assigns the HubSpot thread to the user chosen for its HubSpot account and adds an
//   internal comment with the reason and summary. HubSpot has no idempotency key, so each step done
//   is recorded on the hand-off and a retry skips it.
//
// Outages (429, 5xx) throw so pg-boss retries with the queue's backoff; a refusal, or the last
// attempt, is recorded on the hand-off with fixed copy (never HubSpot's words) and ends the job.
// Logs carry IDs and codes only.

import {
  conversationHandoffs,
  type HandoffId,
  hubspotConnections,
  type OrgId,
  organisations,
  type RetentionWorkspace,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { readWorkspaceHandoffSettings } from '@weir/gateway';
import {
  assignHubspotThread,
  commentHubspotThread,
  type FetchLike,
  IntegrationHttpError,
} from '@weir/integrations';
import {
  conversationChannel,
  HANDOFF_COPY,
  HANDOFF_DELIVERY_PARTS,
  HANDOFF_LIMITS,
  HANDOFF_SHEET_PARAM,
  type HandoffDelivery,
  type HandoffDeliveryPart,
  handoffDeliverJobSchema,
  hubspotThreadOf,
  hubspotTokenPurpose,
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
  readHandoffDeliveries,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, eq, or, sql } from 'drizzle-orm';
import { type ChannelRegistry, createChannelRegistry } from './channels';
import { ChannelError } from './channels/types';
import { engineVaultFromEnv } from './connection-store';
import type { Clock } from './types';
import type { WorkerBoss } from './workers';

const ACTOR = { kind: 'system', id: 'handoff.deliver', label: 'Hand-off delivery' } as const;

export interface HandoffDeliveryDeps {
  clock: Clock;
  /** Where the guest's line goes. Default: web chat and HubSpot (D-106, D-218). */
  channels?: ChannelRegistry;
  /** Opens HubSpot tokens. Default: the engine's vault from the environment. */
  vault?: Vault;
  /** Tests only: HubSpot's API. */
  hubspot?: { fetch?: FetchLike; baseUrl?: string };
  /** The console's public origin for "Open in Weir" in the HubSpot comment. */
  consoleUrl?: string | null;
  logger?: Logger;
}

export interface DeliveryAttempt {
  /** pg-boss will not retry this job again: record the outage as a failure. */
  lastAttempt: boolean;
  signal: AbortSignal;
}

export type HandoffDeliveryOutcome = 'sent' | 'skipped' | 'failed' | 'missing';

/** Thrown for an outage, so pg-boss retries the job. */
export class HandoffDeliveryRetry extends Error {
  override readonly name = 'HandoffDeliveryRetry';
}

interface Loaded {
  id: HandoffId;
  status: string;
  reason: string;
  summary: string;
  conversationId: string | null;
  actorLabel: string;
  delivery: HandoffDelivery | undefined;
}

async function loadHandoff(
  tx: Tx,
  workspaceId: WorkspaceId,
  id: HandoffId,
  part: HandoffDeliveryPart,
) {
  const [row] = await tx
    .select({
      id: conversationHandoffs.id,
      status: conversationHandoffs.status,
      reason: conversationHandoffs.reason,
      summary: conversationHandoffs.summary,
      conversationId: conversationHandoffs.conversationId,
      actor: conversationHandoffs.actor,
      deliveries: conversationHandoffs.deliveries,
    })
    .from(conversationHandoffs)
    .where(and(eq(conversationHandoffs.id, id), eq(conversationHandoffs.workspaceId, workspaceId)));
  if (!row) return null;
  const loaded: Loaded = {
    id: row.id,
    status: row.status,
    reason: row.reason,
    summary: row.summary,
    conversationId: row.conversationId,
    actorLabel: typeof row.actor?.label === 'string' ? row.actor.label : HANDOFF_COPY.weir,
    delivery: readHandoffDeliveries(row.deliveries)[part],
  };
  return loaded;
}

/** Records how one part went (only the delivery record may change, D-276 grants). */
async function record(
  tenant: TenantCtx,
  id: HandoffId,
  part: HandoffDeliveryPart,
  delivery: HandoffDelivery,
): Promise<void> {
  const value: HandoffDelivery = {
    ...delivery,
    detail: delivery.detail ? delivery.detail.slice(0, 300) : null,
  };
  await withTenant(tenant, (tx) =>
    tx
      .update(conversationHandoffs)
      .set({
        deliveries: sql`jsonb_set(${conversationHandoffs.deliveries}, ${`{${part}}`}::text[], ${JSON.stringify(value)}::jsonb)`,
      })
      .where(eq(conversationHandoffs.id, id)),
  );
}

/** The HubSpot connection that owns a conversation (the source of its first event, D-124). */
async function owningConnection(tx: Tx, workspaceId: WorkspaceId, conversationId: string) {
  const [first] = await tx
    .select({ source: schema.events.source })
    .from(schema.events)
    .where(
      and(
        eq(schema.events.workspaceId, workspaceId),
        sql`${schema.events.meta} ? 'conversationId'`,
        sql`${schema.events.meta}->>'conversationId' = ${conversationId}`,
      ),
    )
    .orderBy(asc(schema.events.ts))
    .limit(1);
  const ownerId = first?.source.kind === 'channel' ? first.source.id : undefined;
  if (!ownerId?.startsWith('hsc_')) return null;
  const [connection] = await tx
    .select({
      id: hubspotConnections.id,
      portalId: hubspotConnections.portalId,
      tokenEnc: hubspotConnections.tokenEnc,
      replyAs: hubspotConnections.replyAsActor,
      status: hubspotConnections.status,
    })
    .from(hubspotConnections)
    .where(
      and(
        eq(hubspotConnections.id, ownerId as never),
        eq(hubspotConnections.workspaceId, workspaceId),
      ),
    );
  return connection ?? null;
}

/** "Open in Weir" for the hand-off, or null without a usable console URL. */
async function linkOf(
  tx: Tx,
  orgId: OrgId,
  workspaceId: WorkspaceId,
  id: HandoffId,
  consoleUrl: string | null | undefined,
): Promise<string | null> {
  if (!consoleUrl) return null;
  let base: URL;
  try {
    base = new URL(consoleUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
  const [place] = await tx
    .select({ slug: organisations.slug })
    .from(workspaces)
    .innerJoin(organisations, eq(organisations.id, workspaces.orgId))
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.orgId, orgId)));
  if (!place) return null;
  const origin = base.toString().replace(/\/+$/, '');
  return `${origin}/${encodeURIComponent(place.slug)}/${encodeURIComponent(workspaceId)}/handoffs?${HANDOFF_SHEET_PARAM}=${id}`;
}

function hubspotFailure(error: IntegrationHttpError): string {
  switch (error.code) {
    case 'unauthorized':
      return HANDOFF_COPY.delivery.tokenRefused;
    case 'forbidden':
      return HANDOFF_COPY.delivery.scopeMissing(error.missingScope ?? 'conversations.write');
    case 'not_found':
      return HANDOFF_COPY.delivery.threadGone;
    default:
      return HANDOFF_COPY.delivery.refused;
  }
}

/** Sends the guest's line once. */
async function deliverGuest(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  loaded: Loaded,
  deps: HandoffDeliveryDeps,
  attempt: DeliveryAttempt,
): Promise<HandoffDeliveryOutcome> {
  const at = () => deps.clock.now().toISOString();
  const conversationId = loaded.conversationId;
  if (!conversationId || loaded.status !== 'open') {
    await record(tenant, loaded.id, 'guest', {
      state: 'skipped',
      at: at(),
      detail: HANDOFF_COPY.delivery.guestPaused,
    });
    return 'skipped';
  }
  const channel = (deps.channels ?? createChannelRegistry())[conversationChannel(conversationId)];
  if (!channel) {
    await record(tenant, loaded.id, 'guest', {
      state: 'failed',
      at: at(),
      detail: HANDOFF_COPY.delivery.guestFailed,
    });
    return 'failed';
  }
  try {
    await channel.send({
      tenant: { orgId: tenant.orgId, workspaceId },
      to: conversationId,
      text: HANDOFF_COPY.guestLine,
      idempotencyKey: `handoff:${loaded.id}`,
      test: false,
      now: deps.clock.now(),
      signal: attempt.signal,
    });
  } catch (error) {
    if (!(error instanceof ChannelError)) throw error;
    const final = !error.retryable || attempt.lastAttempt;
    // The adapters' messages are fixed copy (no guest words, no third party's answer).
    await record(tenant, loaded.id, 'guest', {
      state: final ? 'failed' : 'pending',
      at: at(),
      detail: error.message,
    });
    deps.logger?.warn(
      { handoffId: loaded.id, part: 'guest', retryable: error.retryable },
      'hand-off line not delivered',
    );
    if (!final) throw new HandoffDeliveryRetry(error.message);
    return 'failed';
  }
  await record(tenant, loaded.id, 'guest', { state: 'sent', at: at(), detail: null });
  return 'sent';
}

/** Assigns the thread and adds the comment, each once. */
async function deliverHubspot(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  loaded: Loaded,
  deps: HandoffDeliveryDeps,
  attempt: DeliveryAttempt,
): Promise<HandoffDeliveryOutcome> {
  const at = () => deps.clock.now().toISOString();
  const finish = async (
    state: 'sent' | 'skipped' | 'failed',
    detail: string | null,
    done: string[],
  ) => {
    await record(tenant, loaded.id, 'hubspot', { state, at: at(), detail, done });
    return state;
  };
  const thread = loaded.conversationId ? hubspotThreadOf(loaded.conversationId) : null;
  if (!thread || !loaded.conversationId) {
    return finish('skipped', HANDOFF_COPY.delivery.noConnection, []);
  }
  const conversationId = loaded.conversationId;
  const prepared = await withTenant(tenant, async (tx) => {
    const connection = await owningConnection(tx, workspaceId, conversationId);
    const settings = await readWorkspaceHandoffSettings(tx, workspaceId);
    const link = await linkOf(tx, tenant.orgId, workspaceId, loaded.id, deps.consoleUrl);
    return { connection, settings, link };
  });
  const { connection, settings, link } = prepared;
  const done = [...(loaded.delivery?.done ?? [])];
  if (!connection || connection.portalId !== thread.portalId) {
    return finish('failed', HANDOFF_COPY.delivery.noConnection, done);
  }
  if (connection.status === 'paused') return finish('skipped', HANDOFF_COPY.delivery.paused, done);
  const assignee = settings.hubspotAssignees.find((a) => a.connectionId === connection.id);
  const steps = [
    ...(assignee && !done.includes('assigned') ? ['assigned'] : []),
    ...(settings.hubspotComment && !done.includes('commented') ? ['commented'] : []),
  ];
  if (steps.length === 0) {
    return done.length > 0
      ? finish('sent', null, done)
      : finish('skipped', HANDOFF_COPY.delivery.nothingToDo, done);
  }
  const vault = deps.vault ?? engineVaultFromEnv();
  let token: string;
  try {
    token = await vault.decrypt(
      { orgId: tenant.orgId, purpose: hubspotTokenPurpose(connection.id) },
      connection.tokenEnc,
    );
  } catch {
    return finish('failed', HANDOFF_COPY.delivery.tokenUnreadable, done);
  }
  const http = {
    ...(deps.hubspot?.fetch ? { fetch: deps.hubspot.fetch } : {}),
    ...(deps.hubspot?.baseUrl ? { baseUrl: deps.hubspot.baseUrl } : {}),
    signal: attempt.signal,
  };
  try {
    for (const step of steps) {
      if (step === 'assigned' && assignee) {
        await assignHubspotThread(token, thread.threadId, assignee.actorId, http);
      } else {
        const text = HANDOFF_COPY.comment({
          reason: loaded.reason,
          summary: loaded.summary,
          by: loaded.actorLabel,
          link,
        }).slice(0, HANDOFF_LIMITS.commentMax);
        await commentHubspotThread(token, thread.threadId, text, connection.replyAs, http);
      }
      done.push(step);
      await record(tenant, loaded.id, 'hubspot', {
        state: 'pending',
        at: at(),
        detail: null,
        done,
      });
    }
  } catch (error) {
    if (!(error instanceof IntegrationHttpError)) throw error;
    deps.logger?.warn(
      { handoffId: loaded.id, part: 'hubspot', code: error.code, status: error.status },
      'hand-off not delivered to HubSpot',
    );
    if (error.retryable) {
      if (attempt.lastAttempt) return finish('failed', HANDOFF_COPY.delivery.gaveUp, done);
      await record(tenant, loaded.id, 'hubspot', {
        state: 'pending',
        at: at(),
        detail: HANDOFF_COPY.delivery.unavailable,
        done,
      });
      throw new HandoffDeliveryRetry(HANDOFF_COPY.delivery.unavailable);
    }
    return finish('failed', hubspotFailure(error), done);
  }
  return finish('sent', null, done);
}

/** Performs one `handoff.deliver` job. Throws only when retrying can help. */
export async function deliverHandoff(
  data: unknown,
  deps: HandoffDeliveryDeps,
  attempt: DeliveryAttempt,
): Promise<HandoffDeliveryOutcome> {
  const parsed = handoffDeliverJobSchema.safeParse(data);
  if (!parsed.success) return 'missing';
  const job = parsed.data;
  const workspaceId = job.workspaceId as WorkspaceId;
  const tenant: TenantCtx = {
    orgId: job.orgId as OrgId,
    workspaceIds: [workspaceId],
    actor: ACTOR,
  };
  const loaded = await withTenant(tenant, (tx) =>
    loadHandoff(tx, workspaceId, job.handoffId as HandoffId, job.part),
  );
  if (!loaded) return 'missing';
  // Already settled (a duplicate job, or a retry after the record was written).
  if (loaded.delivery && loaded.delivery.state !== 'pending') return 'skipped';
  return job.part === 'guest'
    ? deliverGuest(tenant, workspaceId, loaded, deps, attempt)
    : deliverHubspot(tenant, workspaceId, loaded, deps, attempt);
}

/**
 * After a restore (ADR 0006 section 6): what a workspace's hand-offs still had to send is marked as
 * not sent, so their queued jobs do nothing. The engine must be stopped. Returns how many.
 */
export async function skipPendingDeliveries(
  { orgId, workspaceId }: RetentionWorkspace,
  clock: Clock,
): Promise<number> {
  const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: ACTOR };
  const pending = await withTenant(tenant, (tx) =>
    tx
      .select({ id: conversationHandoffs.id, deliveries: conversationHandoffs.deliveries })
      .from(conversationHandoffs)
      .where(
        and(
          eq(conversationHandoffs.workspaceId, workspaceId),
          or(
            ...HANDOFF_DELIVERY_PARTS.map(
              (part) =>
                sql`${conversationHandoffs.deliveries}->${part}::text->>'state' = 'pending'`,
            ),
          ),
        ),
      ),
  );
  let skipped = 0;
  for (const { id, deliveries } of pending) {
    const read = readHandoffDeliveries(deliveries);
    for (const part of HANDOFF_DELIVERY_PARTS) {
      const delivery = read[part];
      if (delivery?.state !== 'pending') continue;
      await record(tenant, id, part, {
        ...delivery,
        state: 'skipped',
        at: clock.now().toISOString(),
        detail: HANDOFF_COPY.delivery.restored,
      });
      skipped += 1;
    }
  }
  return skipped;
}

const RETRY_LIMIT =
  QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.handoffDeliver)?.retryLimit ?? 5;

/** Handles a batch of `handoff.deliver` jobs (exported for tests). */
export function handoffDeliveryHandler(deps: HandoffDeliveryDeps) {
  return async (
    jobs: { id: string; data: unknown; retryCount?: number; signal?: AbortSignal }[],
  ): Promise<void> => {
    for (const job of jobs) {
      const outcome = await deliverHandoff(job.data, deps, {
        lastAttempt: (job.retryCount ?? 0) >= RETRY_LIMIT,
        signal: job.signal ?? new AbortController().signal,
      });
      if (outcome === 'missing') {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.handoffDeliver, jobId: job.id },
          'dropped a hand-off job whose hand-off is missing or invalid',
        );
      }
    }
  };
}

/** Starts the `handoff.deliver` worker on a started `boss` (its queue is created with the others). */
export async function registerHandoffWorker(
  boss: WorkerBoss,
  deps: HandoffDeliveryDeps,
): Promise<void> {
  await boss.work(
    QUEUE_NAMES.handoffDeliver,
    { localConcurrency: 4, pollingIntervalSeconds: 2, notifyPollingIntervalSeconds: 2 },
    handoffDeliveryHandler(deps),
  );
}
