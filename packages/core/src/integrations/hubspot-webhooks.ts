// HubSpot webhooks for instant delivery (D-238).
//
// `receiveHubspotWebhook` serves the api's POST /v1/hooks/hubspot/{connectionId}: it finds the
// connection (only one whose webhooks are on), opens the app's client secret, checks HubSpot's v3
// signature (five minutes, constant-time) and queues one `hubspot.sync` job per thread with a new
// message and per new ticket. It never calls HubSpot, so it answers well inside HubSpot's timeout,
// and a refused call stores nothing.
//
// `syncHubspotItem` is the engine's `hubspot.sync` job: it reads that one thread or ticket and
// publishes through the poller's own code path (hubspot-read.ts), so idempotency keys make a call
// HubSpot delivers twice, or a message the poller also reads, harmless. Polling continues every
// few minutes as a fallback while webhooks are on.

import {
  type HubspotConnectionId,
  hubspotConnections,
  hubspotWebhookTenant,
  type JobQueue,
  jobQueue,
  startJobQueue,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import {
  getHubspotThread,
  getHubspotTicket,
  type HubspotSignatureCheck,
  hubspotWebhookWork,
  IntegrationHttpError,
  incomingMessagesAfter,
  listThreadMessages,
  parseHubspotWebhookEvents,
  verifyHubspotSignature,
} from '@weir/integrations';
import {
  hubspotInboxScope,
  hubspotReadsInbox,
  hubspotSyncJobSchema,
  hubspotSyncSingletonKey,
  hubspotWebhookSecretPurpose,
  QUEUE_NAMES,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { eq } from 'drizzle-orm';
import {
  type HubspotPollDeps,
  type HubspotPublished,
  openReader,
  publishThreadMessages,
  publishTicket,
  recordFailure,
} from './hubspot-read';

const WEBHOOK_ACTOR = { kind: 'system', id: 'hubspot.webhook', label: 'HubSpot webhook' } as const;

export interface HubspotWebhookInput {
  connectionId: string;
  method: string;
  /** The URLs the call may have been addressed to (public hosts of the api). */
  uris: readonly string[];
  rawBody: Uint8Array;
  signature: string | undefined;
  timestamp: string | undefined;
  now: Date;
  vault: Vault;
  /** The job producer (tests); the process's pg-boss producer when absent. */
  queue?: JobQueue;
}

export type HubspotWebhookResult =
  | { kind: 'not_found' }
  | { kind: 'unauthorized'; reason: Exclude<HubspotSignatureCheck, 'ok'> }
  | { kind: 'invalid' }
  | { kind: 'accepted'; threads: number; tickets: number };

/**
 * Verifies and queues one HubSpot webhook call. `not_found` for an unknown connection or one whose
 * webhooks are off (the same answer, so IDs cannot be probed); `unauthorized` for a missing,
 * expired or wrong signature; `invalid` for a signed body that is not HubSpot's event list.
 */
export async function receiveHubspotWebhook(
  input: HubspotWebhookInput,
): Promise<HubspotWebhookResult> {
  const found = await hubspotWebhookTenant(input.connectionId);
  if (!found) return { kind: 'not_found' };
  const tenant: TenantCtx = {
    orgId: found.orgId,
    workspaceIds: [found.workspaceId],
    actor: WEBHOOK_ACTOR,
  };
  const row = await withTenant(tenant, (tx) =>
    tx
      .select({
        status: hubspotConnections.status,
        portalId: hubspotConnections.portalId,
        tickets: hubspotConnections.tickets,
        webhooks: hubspotConnections.webhooks,
        secretEnc: hubspotConnections.webhookSecretEnc,
      })
      .from(hubspotConnections)
      .where(eq(hubspotConnections.id, found.connectionId))
      .then((rows) => rows[0]),
  );
  if (!row?.webhooks || !row.secretEnc) return { kind: 'not_found' };
  const secret = await input.vault.decrypt(
    { orgId: found.orgId, purpose: hubspotWebhookSecretPurpose(found.connectionId) },
    row.secretEnc,
  );
  const check = verifyHubspotSignature({
    secret,
    method: input.method,
    uris: input.uris,
    body: input.rawBody,
    signature: input.signature,
    timestamp: input.timestamp,
    now: input.now,
  });
  if (check !== 'ok') return { kind: 'unauthorized', reason: check };

  const events = parseHubspotWebhookEvents(input.rawBody);
  if (!events) return { kind: 'invalid' };
  const work = hubspotWebhookWork(events, row.portalId);
  return queueHubspotWork(
    tenant,
    found,
    { status: row.status, tickets: row.tickets },
    work,
    input.now,
    input.queue,
  );
}

/**
 * Queues one `hubspot.sync` job per thread and ticket a webhook named for one connection and
 * records the call (D-238; D-313 reuses it for the app's own webhooks). A paused or failed
 * connection queues nothing, and HubSpot still gets its 2xx, so it does not retry.
 */
export async function queueHubspotWork(
  tenant: TenantCtx,
  found: { orgId: string; workspaceId: string; connectionId: string },
  row: { status: string; tickets: boolean },
  work: { threadIds: readonly string[]; ticketIds: readonly string[] },
  now: Date,
  producer?: JobQueue,
): Promise<{ kind: 'accepted'; threads: number; tickets: number }> {
  const ticketIds = row.tickets ? work.ticketIds : [];
  const live = row.status === 'active';
  const base = {
    orgId: found.orgId,
    workspaceId: found.workspaceId,
    connectionId: found.connectionId,
  };
  const queue = producer ?? jobQueue;
  if (!producer && live && work.threadIds.length + ticketIds.length > 0) await startJobQueue();
  return span(
    'hubspot.webhook',
    {
      orgId: found.orgId,
      workspaceId: found.workspaceId,
      'weir.hubspot_connection_id': found.connectionId,
    },
    () =>
      withTenant(tenant, async (tx) => {
        if (live) {
          for (const threadId of work.threadIds) {
            await queue.send(
              tx,
              QUEUE_NAMES.hubspotSync,
              { ...base, threadId },
              { singletonKey: hubspotSyncSingletonKey({ ...base, threadId }) },
            );
          }
          for (const ticketId of ticketIds) {
            await queue.send(
              tx,
              QUEUE_NAMES.hubspotSync,
              { ...base, ticketId },
              { singletonKey: hubspotSyncSingletonKey({ ...base, ticketId }) },
            );
          }
        }
        await tx
          .update(hubspotConnections)
          .set({ lastWebhookAt: now.toISOString() })
          .where(eq(hubspotConnections.id, found.connectionId as HubspotConnectionId));
        return {
          kind: 'accepted' as const,
          threads: live ? work.threadIds.length : 0,
          tickets: live ? ticketIds.length : 0,
        };
      }),
  );
}

export interface HubspotSyncResult {
  /** `rate_limited`: the gateway's rate limit refused an item; run the job again. */
  status: 'done' | 'skipped' | 'failed' | 'rate_limited';
  messages: number;
  tickets: number;
  /** With `rate_limited`: seconds until the gateway has room again. */
  retryAfterSeconds?: number;
}

const syncResult = (
  published: HubspotPublished,
  counts: { messages: number; tickets: number },
): HubspotSyncResult =>
  published.retryAfterSeconds === undefined
    ? { status: 'done', ...counts }
    : { status: 'rate_limited', ...counts, retryAfterSeconds: published.retryAfterSeconds };

/**
 * The `hubspot.sync` job (D-238): reads one thread or ticket a webhook named and publishes what is
 * new, exactly as a poll would. HubSpot's own rate limit or an outage throws, so pg-boss retries the
 * job; the gateway's rate limit answers `rate_limited` with the wait, and the worker queues the job
 * again; a refused token marks the connection failed, as polling does.
 */
export async function syncHubspotItem(
  data: unknown,
  deps: HubspotPollDeps,
): Promise<HubspotSyncResult> {
  const parsed = hubspotSyncJobSchema.safeParse(data);
  if (!parsed.success) return { status: 'skipped', messages: 0, tickets: 0 };
  const job = parsed.data;
  const reader = await openReader(job, deps);
  if ('status' in reader) return { status: 'skipped', messages: 0, tickets: 0 };
  const { row, token, options } = reader;
  return span(
    'hubspot.sync',
    {
      orgId: reader.orgId,
      workspaceId: reader.workspaceId,
      'weir.hubspot_connection_id': reader.connectionId,
    },
    async (): Promise<HubspotSyncResult> => {
      try {
        if (job.threadId) {
          const thread = await getHubspotThread(token, job.threadId, options);
          if (!thread) return { status: 'skipped', messages: 0, tickets: 0 };
          // The inboxes the connection answers, as polling reads them.
          if (!hubspotReadsInbox(hubspotInboxScope(row), thread.inboxId)) {
            return { status: 'skipped', messages: 0, tickets: 0 };
          }
          const all = await listThreadMessages(token, thread.id, options);
          // Only messages after the poll cursor: older ones were read by a poll (or arrived before
          // the connection, or while it was paused, and are never answered).
          const fresh = incomingMessagesAfter(all, new Date(row.messagesAfter));
          const published = await publishThreadMessages(reader, thread, all, fresh);
          return syncResult(published, { messages: published.accepted, tickets: 0 });
        }
        if (job.ticketId && row.tickets) {
          const ticket = await getHubspotTicket(token, job.ticketId, options);
          if (!ticket || Date.parse(ticket.createdAt) <= Date.parse(row.ticketsAfter)) {
            return { status: 'skipped', messages: 0, tickets: 0 };
          }
          const published = await publishTicket(reader, ticket);
          return syncResult(published, { messages: 0, tickets: published.accepted });
        }
        return { status: 'skipped', messages: 0, tickets: 0 };
      } catch (error) {
        if (!(error instanceof IntegrationHttpError)) throw error;
        if (error.retryable) throw error;
        if (error.code === 'not_found') return { status: 'skipped', messages: 0, tickets: 0 };
        const { failed } = await recordFailure(reader, error);
        return { status: failed ? 'failed' : 'skipped', messages: 0, tickets: 0 };
      }
    },
  );
}
