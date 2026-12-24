// The web chat channel (SPEC FR-20, FR-46, FR-113, SEC-03, SEC-08, D-06, D-13, D-78, D-124):
// endpoints are `webhooks` rows with `channel = 'webchat'`. Creating one seals a fresh signing
// secret and returns it once. A signed delivery is authenticated before the tenant is known
// (webhook_lookup), then becomes a `guest.message.received` event through gateway.publish()
// (golden rule 2) with a verified webhook principal; replies the conversation received are read
// back by the same signed endpoint. Guest words never reach logs, spans or the ledger (D-95).

import { roleCan } from '@weir/auth/authz';
import {
  agentTurns,
  type CorrelationId,
  conversationMessages,
  findWebhookBySlug,
  type MessageId,
  newId,
  schema,
  type TenantCtx,
  type Tx,
  type WebhookCredential,
  type WebhookId,
  type WorkspaceId,
  webhooks,
  withTenant,
} from '@weir/db';
import { type GatewayDeps, type PublishResult, publish, systemClock } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  Conflict,
  eventSourceSchema,
  Forbidden,
  GUEST_MESSAGE_EVENT,
  guestMessageData,
  NotFound,
  ValidationFailed,
  type WebchatInbound,
  webchatInboundSchema,
  webchatRepliesQuerySchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import { newWebhookSecret, type SignatureFailure, verifyWebhookSignature } from './signature';

export type { WebhookCredential };

const { events } = schema;

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

/** The vault purpose a webhook's secret is sealed for (D-124). */
export const webhookSecretPurpose = (id: string) => `webhook:${id}`;

/** Copy of the hooks endpoints (D-124). */
export const HOOK_COPY = {
  notFound: 'No webhook at this address.',
  unauthorized: 'The signature is missing, expired or does not match.',
  conversationTaken: 'This conversation belongs to another channel.',
  noConversation: 'No conversation with that ID.',
} as const;

function zodIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]) {
  return issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

// ---------------------------------------------------------------------------------------------
// Creating a channel

export interface WebchatChannelManager {
  tenant: TenantCtx;
  role: string;
}

export interface CreatedWebchatChannel {
  id: WebhookId;
  name: string;
  slug: string;
  /** Shown once (D-124); only its sealed form is stored. */
  secret: string;
}

const SLUG = /^[a-z0-9-]{3,40}$/;

/**
 * Creates a web chat channel endpoint in `workspaceId` (Owner and Admin, `api_keys:manage`,
 * D-13). Returns the signing secret once; the ledger records `webhook.created`.
 */
export async function createWebchatChannel(
  manager: WebchatChannelManager,
  workspaceId: WorkspaceId,
  input: { name: string; slug: string },
  deps: { vault: Vault },
): Promise<CreatedWebchatChannel> {
  if (!roleCan(manager.role, 'api_keys:manage')) throw new Forbidden(FORBIDDEN);
  const { tenant } = manager;
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const name = input.name.trim();
  const slug = input.slug.trim();
  const issues = [
    ...(name.length < 3 || name.length > 100
      ? [{ path: 'name', message: 'Use 3 to 100 characters.' }]
      : []),
    ...(SLUG.test(slug)
      ? []
      : [{ path: 'slug', message: 'Use 3 to 40 lower case letters, digits or dashes.' }]),
  ];
  if (issues.length > 0) throw new ValidationFailed('The channel could not be created.', issues);
  const id = newId('whk');
  const secret = newWebhookSecret();
  const secretEnc = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: webhookSecretPurpose(id) },
    secret,
  );
  return span('webchat.channel.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [taken] = await tx
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(
          and(
            eq(webhooks.workspaceId, workspaceId),
            eq(webhooks.slug, slug),
            ne(webhooks.status, 'revoked'),
          ),
        );
      if (taken) {
        throw new ValidationFailed('The channel could not be created.', [
          { path: 'slug', message: 'Another webhook in this workspace uses this address.' },
        ]);
      }
      await tx.insert(webhooks).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name,
        slug,
        eventName: GUEST_MESSAGE_EVENT,
        channel: 'webchat',
        secretEnc,
        createdBy: tenant.userId ?? null,
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'webhook.created',
        actor: tenant.actor,
        subject: { kind: 'webhook', id },
        summary: `${name} web chat channel created`,
        payload: { slug, eventName: GUEST_MESSAGE_EVENT, channel: 'webchat' },
      });
      return { id, name, slug, secret };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Authenticating a delivery

export type WebhookAuthResult =
  | {
      kind: 'ok';
      webhook: WebhookCredential;
      /** The verified signature's `t` (unix seconds), for the replay guard (D-165). */
      signedAt: number;
    }
  | { kind: 'not_found' }
  | { kind: 'unauthorized'; reason: SignatureFailure; webhookId: WebhookId };

/**
 * Finds the endpoint `slug` of `workspaceId` and checks the delivery's signature over the raw
 * body (SEC-08). Unknown, disabled and deleted endpoints are all `not_found` (D-124, D-165); a
 * plain webhook and a web chat channel both verify here. Throws VaultError when the secret cannot
 * be opened.
 */
export async function authenticateWebhookDelivery(input: {
  workspaceId: string;
  slug: string;
  header: string | undefined;
  rawBody: string | Uint8Array;
  now: Date;
  vault: Vault;
}): Promise<WebhookAuthResult> {
  const webhook = await findWebhookBySlug(input.workspaceId, input.slug);
  if (webhook?.status !== 'active') return { kind: 'not_found' };
  const secret = await input.vault.decrypt(
    { orgId: webhook.orgId, purpose: webhookSecretPurpose(webhook.id) },
    webhook.secretEnc,
  );
  const verdict = verifyWebhookSignature({
    secret,
    header: input.header,
    body: input.rawBody,
    now: input.now,
  });
  return verdict.ok
    ? { kind: 'ok', webhook, signedAt: verdict.timestamp }
    : { kind: 'unauthorized', reason: verdict.reason, webhookId: webhook.id };
}

/** The tenant a verified endpoint acts in, with itself as the actor. */
function webhookTenant(webhook: WebhookCredential, label: string): TenantCtx {
  return {
    orgId: webhook.orgId,
    workspaceIds: [webhook.workspaceId],
    actor: { kind: 'webhook', id: webhook.id, label },
  };
}

// ---------------------------------------------------------------------------------------------
// Conversations

/** Who started a conversation and its correlation (D-124), or null for a new conversation. */
async function conversationOwner(
  tx: Tx,
  workspaceId: WorkspaceId,
  conversationId: string,
): Promise<{ correlationId: CorrelationId; source: { kind: string; id?: string } } | null> {
  // events_conversation_idx; the newest guest message of the conversation.
  const [row] = await tx
    .select({ correlationId: events.correlationId, source: events.source })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        sql`${events.meta} ? 'conversationId'`,
        sql`${events.meta}->>'conversationId' = ${conversationId}`,
        sql`${events.source}->>'kind' = 'channel'`,
      ),
    )
    .orderBy(desc(events.ts))
    .limit(1);
  if (!row) return null;
  const source = eventSourceSchema.parse(row.source);
  return {
    correlationId: row.correlationId,
    source: { kind: source.kind, ...(source.id ? { id: source.id } : {}) },
  };
}

/**
 * The publish() `prepare` hook that claims `conversationId` for the channel source `sourceId`
 * (D-124, D-130): run inside the publish transaction after the workspace lock, so two first
 * messages from different sources cannot both pass. Throws Conflict when another source owns the
 * conversation, and lends the conversation's correlation to the new message.
 */
export function claimConversation(
  workspaceId: WorkspaceId,
  conversationId: string,
  sourceId: string,
): NonNullable<GatewayDeps['prepare']> {
  return async (tx) => {
    const owner = await conversationOwner(tx, workspaceId, conversationId);
    if (!owner) return undefined;
    if (!(owner.source.kind === 'channel' && owner.source.id === sourceId)) {
      throw new Conflict(HOOK_COPY.conversationTaken);
    }
    return { correlationId: owner.correlationId };
  };
}

/** The outcome of a guest message, for the api's answer. */
export interface ReceivedGuestMessage {
  result: PublishResult;
  conversationId: string;
}

/**
 * Publishes a signed web chat delivery as `guest.message.received` (D-124). `body` is the parsed
 * JSON; it is validated here. Throws ValidationFailed for a bad body and Conflict when another
 * source owns the conversation. A blocked event is a result, not an error.
 */
export async function receiveWebchatMessage(
  webhook: WebhookCredential,
  body: unknown,
  deps: Partial<GatewayDeps> = {},
): Promise<ReceivedGuestMessage> {
  const parsed = webchatInboundSchema.safeParse(body);
  if (!parsed.success) {
    throw new ValidationFailed('The message is not valid.', zodIssues(parsed.error.issues));
  }
  const input: WebchatInbound = parsed.data;
  const base = webhookTenant(webhook, 'Web chat');
  const name = await withTenant(base, async (tx) => {
    const [row] = await tx
      .select({ name: webhooks.name })
      .from(webhooks)
      .where(eq(webhooks.id, webhook.id));
    if (!row) throw new NotFound(HOOK_COPY.notFound);
    return row.name;
  });
  const tenant = webhookTenant(webhook, name);
  const clock = deps.clock ?? systemClock;
  const result = await span(
    'webchat.receive',
    { orgId: webhook.orgId, workspaceId: webhook.workspaceId, webhookId: webhook.id },
    () =>
      publish(
        tenant,
        {
          workspaceId: webhook.workspaceId,
          name: GUEST_MESSAGE_EVENT,
          data: guestMessageData(input.conversationId, input.guest, input.message),
          source: { kind: 'channel', id: webhook.id, label: name },
          principal: {
            kind: 'webhook',
            webhookId: webhook.id,
            workspaceId: webhook.workspaceId,
            signatureVerified: true,
          },
          idempotencyBasis: {
            kind: 'channel',
            conversationId: input.conversationId,
            clientMessageId: input.messageId,
          },
          meta: { conversationId: input.conversationId },
        },
        {
          ...deps,
          clock,
          prepare: claimConversation(webhook.workspaceId, input.conversationId, webhook.id),
        },
      ),
  );
  if (result.accepted) {
    await withTenant(tenant, (tx) =>
      tx
        .update(webhooks)
        .set({
          receivedCount: sql`${webhooks.receivedCount} + 1`,
          lastReceivedAt: result.event.ts,
        })
        .where(eq(webhooks.id, webhook.id)),
    );
  }
  return { result, conversationId: input.conversationId };
}

/** A reply as the widget sees it. */
export interface WebchatReply {
  id: string;
  text: string;
  sentAt: string;
}

/**
 * A reply an agent is writing right now (D-272): `id` is the turn (`turn_…`), `text` the reply so
 * far. The widget shows it as it grows and drops it when a message with the whole reply arrives.
 */
export interface WebchatReplyWriting {
  id: string;
  text: string;
}

export const REPLIES_PAGE_SIZE = 50;

/** Replies written at once in one conversation (one per subscribed agent). */
const WRITING_LIMIT = 10;

/**
 * The outbound messages of a conversation this endpoint started, oldest first, after the `after`
 * message (D-124), and the replies agents are writing into it right now (D-272: a widget polls
 * faster while `writing` is not empty). Throws ValidationFailed for a bad query and NotFound for a
 * conversation the endpoint does not own.
 */
export async function listWebchatReplies(
  webhook: WebhookCredential,
  query: unknown,
): Promise<{ messages: WebchatReply[]; writing: WebchatReplyWriting[] }> {
  const parsed = webchatRepliesQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ValidationFailed('The query is not valid.', zodIssues(parsed.error.issues));
  }
  const { conversationId, after } = parsed.data;
  return withTenant(webhookTenant(webhook, 'Web chat'), async (tx) => {
    const owner = await conversationOwner(tx, webhook.workspaceId, conversationId);
    if (owner?.source.kind !== 'channel' || owner.source.id !== webhook.id) {
      throw new NotFound(HOOK_COPY.noConversation);
    }
    const scope = and(
      eq(conversationMessages.workspaceId, webhook.workspaceId),
      eq(conversationMessages.conversationId, conversationId),
      eq(conversationMessages.direction, 'outbound'),
    );
    let cursor: { sentAt: string; id: string } | null = null;
    if (after) {
      const [row] = await tx
        .select({ sentAt: conversationMessages.sentAt, id: conversationMessages.id })
        .from(conversationMessages)
        .where(and(scope, eq(conversationMessages.id, after as MessageId)));
      cursor = row ?? null;
    }
    const rows = await tx
      .select({
        id: conversationMessages.id,
        text: conversationMessages.body,
        sentAt: conversationMessages.sentAt,
      })
      .from(conversationMessages)
      .where(
        cursor
          ? and(
              scope,
              sql`(${conversationMessages.sentAt}, ${conversationMessages.id}) > (${cursor.sentAt}::timestamptz, ${cursor.id})`,
            )
          : scope,
      )
      .orderBy(asc(conversationMessages.sentAt), asc(conversationMessages.id))
      .limit(REPLIES_PAGE_SIZE);
    // D-272: turns still writing whose message has not been sent (`turn:<id>` is its key, D-123).
    const writing = await tx
      .select({ id: agentTurns.id, text: agentTurns.streamText })
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.workspaceId, webhook.workspaceId),
          eq(agentTurns.conversationId, conversationId),
          eq(agentTurns.streamState, 'writing'),
          ne(agentTurns.status, 'completed'),
          sql`not exists (select 1 from ${conversationMessages} m where m.workspace_id = ${agentTurns.workspaceId} and m.idempotency_key = 'turn:' || ${agentTurns.id})`,
        ),
      )
      .orderBy(asc(agentTurns.createdAt), asc(agentTurns.id))
      .limit(WRITING_LIMIT);
    return {
      messages: rows,
      writing: writing.flatMap((w) => (w.text ? [{ id: w.id, text: w.text }] : [])),
    };
  });
}
