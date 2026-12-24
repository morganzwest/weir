// Hand-offs to people (D-275 to D-278). raiseHandoff() runs inside the producer's transaction:
//
// - the router, for an accepted `conversation.handoff` event (an agent's contract call, an API key,
//   a flow's emit step), in the publish transaction (D-275);
// - the agent turn worker, when a failed turn settles and the agent hands off on failure (D-277);
// - the advancer, when a Hand off step completes or a run fails with "Hand off when a run fails"
//   on (D-278).
//
// It records the hand-off (one open per conversation; one per producer and cause, by its source
// key), writes `handoff.raised`, rings the bell of the workspace's chosen role and posts to the
// Teams channels that hear hand-offs (the notifier, which only enqueues), and enqueues the
// `handoff.deliver` jobs: the guest's one line and, for a HubSpot conversation, the thread's
// assignment and internal comment. Nothing here calls the network, so a slow HubSpot or Teams can
// never hold a publish, a turn or a run.
//
// It lives in @weir/gateway because the router raises hand-offs and the engine may import the
// gateway but never core (D-45). The reason and summary are tenant data: they stay on the hand-off
// row; the ledger keeps their length and hash only (D-95).

import { createHash } from 'node:crypto';
import {
  type CorrelationId,
  defaultNotifier,
  type HandoffId,
  type JobQueue,
  jobQueue,
  type Notifier,
  newId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  clipHandoffText,
  conversationChannel,
  effectiveHandoffPoints,
  HANDOFF_COPY,
  HANDOFF_LIMITS,
  type HandoffDelivery,
  type HandoffDeliveryPart,
  type HandoffPoint,
  type HandoffTrigger,
  QUEUE_NAMES,
  readHandoffSettings,
} from '@weir/schemas';
import { and, eq } from 'drizzle-orm';
import { releaseClaim } from './routing/claims';

const { conversationHandoffs, handoffSettings } = schema;

/** Who handed it off: an agent, a flow, or Weir itself. */
export interface HandoffActor {
  kind: string;
  id: string;
  label: string;
}

export interface RaiseHandoffInput {
  workspaceId: WorkspaceId;
  trigger: HandoffTrigger;
  actor: HandoffActor;
  reason: string;
  summary?: string | null;
  /** The conversation handed off, or null for a run (or an event) without one. */
  conversationId: string | null;
  correlationId?: string | null;
  eventId?: string | null;
  runId?: string | null;
  agentId?: string | null;
  /** A flow step's choice of points; omitted means every point the workspace uses. */
  points?: readonly HandoffPoint[];
  /** One per producer and cause: `evt:<id>`, `turn:<id>`, `step:<id>`, `run:<id>`. */
  sourceKey: string;
  /** The producer already told the guest (an agent turn's reply), so no line is sent. */
  guestTold?: boolean;
  /** Test traffic raises nothing (D-32, D-40). */
  test?: boolean;
  /** The producer's clock. */
  now: Date;
}

export interface RaiseHandoffDeps {
  /** Sends `handoff.deliver`. Defaults to the shared pg-boss producer. */
  queue?: JobQueue;
  /** The bell and Teams. Defaults to @weir/db's notifier. */
  notifier?: Notifier;
}

export type RaiseHandoffResult =
  | { kind: 'raised'; id: HandoffId }
  /** The conversation is already handed off, or this source raised one before. */
  | { kind: 'existing'; id: HandoffId }
  | { kind: 'skipped' };

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The open hand-off of a conversation, or null (the router's "agents stop replying" check). */
export async function openHandoffOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  conversationId: string,
): Promise<HandoffId | null> {
  const [row] = await tx
    .select({ id: conversationHandoffs.id })
    .from(conversationHandoffs)
    .where(
      and(
        eq(conversationHandoffs.workspaceId, workspaceId),
        eq(conversationHandoffs.conversationId, conversationId),
        eq(conversationHandoffs.status, 'open'),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

async function bySourceKey(
  tx: Tx,
  workspaceId: WorkspaceId,
  sourceKey: string,
): Promise<HandoffId | null> {
  const [row] = await tx
    .select({ id: conversationHandoffs.id })
    .from(conversationHandoffs)
    .where(
      and(
        eq(conversationHandoffs.workspaceId, workspaceId),
        eq(conversationHandoffs.sourceKey, sourceKey),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** The workspace's hand-off settings (no row reads as the defaults). */
export async function readWorkspaceHandoffSettings(tx: Tx, workspaceId: WorkspaceId) {
  const [row] = await tx
    .select({
      bellRole: handoffSettings.bellRole,
      teams: handoffSettings.teams,
      hubspot: handoffSettings.hubspot,
      hubspotComment: handoffSettings.hubspotComment,
      hubspotAssignees: handoffSettings.hubspotAssignees,
    })
    .from(handoffSettings)
    .where(eq(handoffSettings.workspaceId, workspaceId));
  return readHandoffSettings(row);
}

/**
 * Raises a hand-off inside the caller's transaction (see the file comment). Returns the existing
 * hand-off when the conversation is already handed off or the source raised one before, so a
 * retried producer is a no-op.
 */
export async function raiseHandoff(
  tx: Tx,
  tenant: TenantCtx,
  input: RaiseHandoffInput,
  deps: RaiseHandoffDeps = {},
): Promise<RaiseHandoffResult> {
  if (input.test) return { kind: 'skipped' };
  const { workspaceId } = input;
  if (!tenant.workspaceIds.includes(workspaceId)) {
    throw new Error('A hand-off must be raised inside its own workspace.');
  }
  const conversationId = clipConversation(input.conversationId);
  const earlier = await bySourceKey(tx, workspaceId, input.sourceKey);
  if (earlier) return { kind: 'existing', id: earlier };
  if (conversationId) {
    const open = await openHandoffOf(tx, workspaceId, conversationId);
    if (open) return { kind: 'existing', id: open };
  }

  const settings = await readWorkspaceHandoffSettings(tx, workspaceId);
  const channel = conversationId ? conversationChannel(conversationId) : null;
  const points = effectiveHandoffPoints(settings, input.points).filter(
    (point) => point !== 'hubspot' || channel === 'hubspot',
  );
  const reason = clipHandoffText(input.reason, HANDOFF_LIMITS.reasonMax) || HANDOFF_COPY.noReason;
  const summary = clipHandoffText(input.summary ?? '', HANDOFF_LIMITS.summaryMax);
  const at = input.now.toISOString();
  const pending = (): HandoffDelivery => ({ state: 'pending', at: null, detail: null });
  const deliveries: Partial<Record<HandoffDeliveryPart, HandoffDelivery>> = {};
  if (conversationId) {
    deliveries.guest = input.guestTold
      ? { state: 'skipped', at, detail: HANDOFF_COPY.delivery.guestByAgent }
      : pending();
  }
  if (points.includes('hubspot')) deliveries.hubspot = pending();

  const id = newId('hof');
  const [inserted] = await tx
    .insert(conversationHandoffs)
    .values({
      id,
      orgId: tenant.orgId,
      workspaceId,
      trigger: input.trigger,
      actor: { kind: input.actor.kind, id: input.actor.id, label: input.actor.label },
      reason,
      summary,
      conversationId,
      channel,
      correlationId: input.correlationId ?? null,
      eventId: input.eventId ?? null,
      runId: input.runId ?? null,
      agentId: input.agentId ?? null,
      points,
      sourceKey: input.sourceKey,
      deliveries: deliveries as Record<string, unknown>,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
    .returning({ id: conversationHandoffs.id });
  if (!inserted) {
    // Another transaction raised one for this source or conversation first.
    const winner =
      (await bySourceKey(tx, workspaceId, input.sourceKey)) ??
      (conversationId ? await openHandoffOf(tx, workspaceId, conversationId) : null);
    return winner ? { kind: 'existing', id: winner } : { kind: 'skipped' };
  }
  // D-355: people have it now; when it is given back it starts again from the first in turn.
  if (conversationId) await releaseClaim(tx, workspaceId, conversationId);

  await append(tx, tenant, {
    workspaceId,
    type: 'handoff.raised',
    actor: { kind: input.actor.kind, id: input.actor.id, label: input.actor.label },
    subject: { kind: 'handoff', id },
    ...(input.correlationId ? { correlationId: input.correlationId as CorrelationId } : {}),
    summary: HANDOFF_COPY.ledger.raised(ledgerLabel(input.actor), conversationId !== null),
    payload: {
      handoffId: id,
      trigger: input.trigger,
      channel,
      eventId: input.eventId ?? null,
      runId: input.runId ?? null,
      agentId: input.agentId ?? null,
      points,
      reasonChars: reason.length,
      reasonHash: sha256(reason),
      summaryChars: summary.length,
    },
  });

  await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
    workspaceId,
    now: input.now,
    notice: {
      kind: 'handoff_requested',
      handoffId: id,
      reason: clipHandoffText(reason, 200),
      by: clipHandoffText(input.actor.label, 100) || HANDOFF_COPY.weir,
      bellRole: settings.bellRole,
      external: points.includes('teams'),
      test: false,
    },
  });

  const queue = deps.queue ?? jobQueue;
  for (const part of Object.keys(deliveries) as HandoffDeliveryPart[]) {
    if (deliveries[part]?.state !== 'pending') continue;
    await queue.send(
      tx,
      QUEUE_NAMES.handoffDeliver,
      { orgId: tenant.orgId, workspaceId, handoffId: id, part },
      { singletonKey: `${id}:${part}` },
    );
  }
  return { kind: 'raised', id };
}

/** D-95: a summary names agents, flows and Weir, never a person or an outside caller. */
const ledgerLabel = (actor: HandoffActor): string =>
  actor.kind === 'agent' || actor.kind === 'flow' || actor.kind === 'system'
    ? actor.label
    : 'Someone';

/** Conversation IDs the store accepts (1..200 characters), else none. */
function clipConversation(value: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 200 ? trimmed : null;
}
