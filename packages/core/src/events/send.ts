// Sending and replaying events from the console (SPEC FR-20, FR-25, D-07, D-08, D-78). Both go
// through gateway.publish() (golden rule 2) as the signed-in person: source `human` with the user's
// ID, and a session principal so the Authentication check binds the source to the session. Both
// need `events:send` (Owner, Admin, Builder; SPEC §2.1, D-08).

import { authorize } from '@weir/auth/authz';
import {
  type CorrelationId,
  type EventId,
  isId,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type GatewayDeps,
  type PublishInput,
  type PublishResult,
  publish,
  systemClock,
} from '@weir/gateway';
import {
  NotFound,
  type SendEventInput,
  sendEventFormSchema,
  ValidationFailed,
  type WeirEvent,
} from '@weir/schemas';
import { findEvent } from './query';

/** Who sends: the console request's tenant, role and signed-in user (D-88). */
export interface EventSender {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
  user: { id: string; name: string };
}

/** Collaborators of publish(); the clock and router default to the production ones. */
export type EventSendDeps = Partial<GatewayDeps>;

/** What the console shows after a send or a replay. */
export interface SentEvent {
  event: WeirEvent;
  accepted: boolean;
  /** Runs the router started (FR-23, D-103). */
  runCount: number;
}

/** Longest source label the gateway stores (§6.2, D-77). */
const LABEL_MAX = 200;
const REPLAY_SUFFIX = ' (replay)';

function senderContext(sender: EventSender): { workspaceId: WorkspaceId; userId: UserId } {
  authorize(sender, 'events:send');
  const workspaceId = sender.workspace.id;
  if (!sender.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  // D-78: the session principal must be the tenant context's user and the source's ID.
  if (!isId('usr', sender.user.id) || sender.tenant.userId !== sender.user.id) {
    throw new NotFound('Workspace not found.');
  }
  return { workspaceId, userId: sender.user.id };
}

function personLabel(name: string, suffix = ''): string {
  const base = name.trim() || 'Person';
  return `${base.slice(0, LABEL_MAX - suffix.length)}${suffix}`;
}

async function publishAs(
  sender: EventSender,
  input: PublishInput,
  deps: EventSendDeps,
): Promise<SentEvent> {
  const result: PublishResult = await publish(sender.tenant, input, {
    clock: deps.clock ?? systemClock,
    ...(deps.router ? { router: deps.router } : {}),
    ...(deps.onBlocked ? { onBlocked: deps.onBlocked } : {}),
    ...(deps.checks ? { checks: deps.checks } : {}),
  });
  return { event: result.event, accepted: result.accepted, runCount: result.routed.runIds.length };
}

/**
 * Publishes an event typed into the console's "Send an event" dialog (FR-20) as the signed-in
 * person (D-07). `form` is the dialog's raw values; it is validated again here. A blocked event is
 * a result (`accepted: false`), not an error.
 */
export async function sendConsoleEvent(
  sender: EventSender,
  form: unknown,
  deps: EventSendDeps = {},
): Promise<SentEvent> {
  const { workspaceId, userId } = senderContext(sender);
  const parsed = sendEventFormSchema.safeParse(form);
  if (!parsed.success) {
    throw new ValidationFailed(
      'The event is not valid.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  const input: SendEventInput = parsed.data;
  return publishAs(
    sender,
    {
      workspaceId,
      name: input.name,
      data: input.data,
      source: { kind: 'human', id: userId, label: personLabel(sender.user.name) },
      principal: { kind: 'session', userId },
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    },
    deps,
  );
}

/**
 * Replays a stored event (FR-25, D-08): a new event with the same name, data, correlation and
 * causation (so the same hop), `meta.replayOf`, no idempotency key, sent by the signed-in person
 * as "{name} (replay)". Every check runs again except Idempotency. Test traffic stays test traffic.
 * Blocked events can be replayed too.
 */
export async function replayEvent(
  sender: EventSender,
  eventId: string,
  deps: EventSendDeps = {},
): Promise<SentEvent> {
  const { workspaceId, userId } = senderContext(sender);
  if (!isId('evt', eventId)) throw new NotFound('Event not found.');
  const original = await withTenant(sender.tenant, (tx) =>
    findEvent(tx, workspaceId, eventId as EventId),
  );
  if (!original) throw new NotFound('Event not found.');
  return publishAs(
    sender,
    {
      workspaceId,
      name: original.name,
      data: original.data,
      source: { kind: 'human', id: userId, label: personLabel(sender.user.name, REPLAY_SUFFIX) },
      principal: { kind: 'session', userId },
      correlationId: original.correlationId as CorrelationId,
      ...(original.causationId ? { causationId: original.causationId as EventId } : {}),
      test: original.test,
      meta: { replayOf: original.id },
    },
    deps,
  );
}
