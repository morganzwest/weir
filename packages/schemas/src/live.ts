// Live updates over Server-Sent Events (SPEC FR-26, NFR-03, §8 `GET /v1/stream`, BUILD_PLAN §3.5,
// D-90). Shared by the api's SSE hub and the console's live client so both agree on topics, frame
// names and message shapes.
//
// Every message names a ledger entry of the workspace by its gapless sequence number, which is also
// the SSE `id`, so a client that reconnects with `Last-Event-ID` resumes exactly where it stopped.
// Messages carry IDs only: clients fetch details through permission-checked queries.

import { z } from 'zod';
import { typeIdString } from './event';
import { ledgerSubjectSchema } from './ledger';

/** Topics a stream can subscribe to (`?topics=events,runs`). */
// D-133 adds `notifications`: the signed-in member's own bell, woken per user, never a ledger topic.
// D-273 adds `replies`: agent replies being written live, as touches of their turn, never a ledger
// topic (only pages that show a conversation follow it).
export const LIVE_TOPICS = [
  'events',
  'runs',
  'approvals',
  'knowledge',
  'ledger',
  'notifications',
  'replies',
] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];

export const isLiveTopic = (value: unknown): value is LiveTopic =>
  typeof value === 'string' && (LIVE_TOPICS as readonly string[]).includes(value);

/** Ledger type prefix to topic. `ledger` receives every entry. */
const TOPIC_BY_PREFIX: Readonly<Record<string, LiveTopic>> = {
  event: 'events',
  run: 'runs',
  step: 'runs',
  approval: 'approvals',
  knowledge: 'knowledge',
};

/** The topics a ledger entry of this type is published on, in LIVE_TOPICS order. */
export function topicsForLedgerType(type: string): LiveTopic[] {
  const prefix = type.slice(0, type.indexOf('.'));
  const topic = TOPIC_BY_PREFIX[prefix];
  return topic === undefined ? ['ledger'] : [topic, 'ledger'];
}

/** Server heartbeat: a comment line every 15 s keeps proxies from closing an idle stream. */
export const LIVE_HEARTBEAT_MS = 15_000;
/** Clients treat a stream silent for this long as dead and reconnect. */
export const LIVE_STALL_MS = 45_000;
/** Reconnect backoff bounds for clients (full jitter between 0 and the capped exponential). */
export const LIVE_BACKOFF = { baseMs: 1_000, maxMs: 30_000 } as const;
/** A resume more than this many entries behind gets a `reset` instead of a replay. */
export const LIVE_CATCH_UP_MAX = 1_000;

/** SSE event names besides the topics. */
export const LIVE_CONTROL_EVENTS = ['ready', 'reset', 'touch'] as const;

/**
 * Data of `touch` (D-105): something of this subject changed without a ledger entry (a step
 * started, a run parked or went to sleep). Sent without an `id`, so it is not resumable: a client
 * that misses one catches up with the next ledger message or reconnect. `subject` null means
 * "many things changed": refetch everything of the topic.
 */
export const liveTouchSchema = z.object({
  topic: z.enum(LIVE_TOPICS),
  subject: ledgerSubjectSchema.nullable(),
});
export type LiveTouch = z.infer<typeof liveTouchSchema>;

/** Wake-up payloads (`pg_notify('ws:<id>', …)`) the hub forwards as `touch`, by `t` (D-105). */
// D-121 adds knowledge sources whose indexing progressed (`{ t: 'knowledge', id }`).
// D-273 adds turns whose reply is being written (`{ t: 'reply', id: 'turn_…' }`): IDs only, the
// text is fetched through a permission-checked query.
const TOUCH_NOTIFICATION = z.discriminatedUnion('t', [
  z.object({ t: z.literal('run'), id: typeIdString('run') }),
  z.object({ t: z.literal('knowledge'), id: typeIdString('ks') }),
  z.object({ t: z.literal('reply'), id: typeIdString('turn') }),
]);

/** The wake-up payload of a turn whose reply is being written (D-273): about 50 bytes. */
export const replyWake = (turnId: string): string => JSON.stringify({ t: 'reply', id: turnId });

/** The touch a workspace notification stands for, or null (events and anything unknown). */
export function touchForNotification(payload: string): LiveTouch | null {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  const parsed = TOUCH_NOTIFICATION.safeParse(json);
  if (!parsed.success) return null;
  switch (parsed.data.t) {
    case 'run':
      return { topic: 'runs', subject: { kind: 'run', id: parsed.data.id } };
    case 'knowledge':
      return { topic: 'knowledge', subject: { kind: 'knowledge', id: parsed.data.id } };
    case 'reply':
      return { topic: 'replies', subject: { kind: 'turn', id: parsed.data.id } };
  }
}

/**
 * A member's notifications changed (`{ t: 'notification', u: 'usr_…' }`, D-133): one was raised
 * for them or they read some in another tab. Only that member's `notifications` streams get the
 * `touch`, with no subject (the bell refetches its few rows). Null for anything else.
 */
const NOTIFICATION_WAKE = z.object({ t: z.literal('notification'), u: typeIdString('usr') });

export function notificationWakeOf(payload: string): { userId: string; touch: LiveTouch } | null {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  const parsed = NOTIFICATION_WAKE.safeParse(json);
  if (!parsed.success) return null;
  return { userId: parsed.data.u, touch: { topic: 'notifications', subject: null } };
}

/** `id` of every frame: the ledger sequence number, as decimal digits. */
export const liveCursorSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/)
  .transform(Number)
  .refine(Number.isSafeInteger);

/** Parses a `Last-Event-ID`; anything malformed means "no cursor". */
export function parseLiveCursor(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = liveCursorSchema.safeParse(value.trim());
  return parsed.success ? parsed.data : null;
}

/** `?topics=events,runs`: comma separated, at least one, no unknown names, duplicates collapsed. */
export const liveTopicsParamSchema = z
  .string()
  .max(200)
  .transform((value, ctx) => {
    const names = value
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const unknown = names.filter((name) => !isLiveTopic(name));
    if (names.length === 0 || unknown.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: `Choose one or more topics from ${LIVE_TOPICS.join(', ')}.`,
      });
      return z.NEVER;
    }
    return LIVE_TOPICS.filter((topic) => names.includes(topic));
  });

/** Data of a topic message: which ledger entry happened, by ID. */
export const liveMessageSchema = z.object({
  seq: z.number().int().min(1),
  type: z.string().min(1),
  subject: ledgerSubjectSchema,
  correlationId: z.string().nullable(),
  ts: z.string(),
});
export type LiveMessage = z.infer<typeof liveMessageSchema>;

/** Data of `ready`, sent once when a stream opens. */
export const liveReadySchema = z.object({
  workspaceId: z.string(),
  topics: z.array(z.enum(LIVE_TOPICS)),
  /** The cursor the stream starts after. */
  head: z.number().int().min(0),
  /** True when the stream replays entries after the client's Last-Event-ID. */
  resumed: z.boolean(),
});
export type LiveReady = z.infer<typeof liveReadySchema>;

/**
 * Data of `reset`: the client missed too much (or its cursor is unknown), so it should refetch
 * whatever it shows. The stream continues from `head`.
 */
export const liveResetSchema = z.object({ head: z.number().int().min(0) });
export type LiveReset = z.infer<typeof liveResetSchema>;
