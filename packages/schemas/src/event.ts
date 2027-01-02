// Event envelope and gateway vocabulary (SPEC FR-21, FR-22, §6.2, D-06, D-77). Shared by the
// gateway (writes events), the api (returns them), the engine (routes them) and the console.
//
// TypeIDs are checked by pattern here because @weir/schemas may not import @weir/db, where
// the TypeID helpers live; the pattern is the same one the database check constraints use.

import { z } from 'zod';
import { INBOX_KEY_PATTERN } from './agent-conversations';
import { gatewayCheckSchema } from './problem-details';

/** FR-21: lower-case dot-separated segments, at least two. */
export const EVENT_NAME_PATTERN = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;

/** Longest event name the gateway accepts (D-77). */
export const EVENT_NAME_MAX_LENGTH = 200;

/** Largest `data` the gateway accepts, measured as RFC 8785 canonical JSON in UTF-8 (D-77). */
export const EVENT_DATA_MAX_BYTES = 256 * 1024;

/** SPEC §6.2 `source.kind`. */
export const EVENT_SOURCE_KINDS = [
  'agent',
  'flow',
  'webhook',
  'schedule',
  'human',
  'api',
  'channel',
  'mcp',
] as const;
export type EventSourceKind = (typeof EVENT_SOURCE_KINDS)[number];

export const EVENT_STATUSES = ['accepted', 'blocked'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

/** FR-22: the gateway checks, in the order they run. `k` on each recorded check. */
export const GATEWAY_CHECK_NAMES = [
  'Authentication',
  'Schema',
  'Permission',
  'Budget',
  'Rate limit',
  'Hop limit',
  'Agent chain',
  'Idempotency',
] as const;
export type GatewayCheckName = (typeof GATEWAY_CHECK_NAMES)[number];

/** Detail recorded for a check that did not run because an earlier one failed (FR-22). */
export const SKIPPED_CHECK_DETAIL = 'Skipped';

/** Prefix of every key the gateway derives (D-06). Client keys may not start with it. */
export const DERIVED_IDEMPOTENCY_KEY_PREFIX = 'drv:';

/** Longest explicit `Idempotency-Key` a client may send (D-77). */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

const TYPEID_SUFFIX = '[0-7][0-9a-hjkmnp-tv-z]{25}';

/** zod string that must be a TypeID with the given prefix (SPEC §6.1). */
export function typeIdString(prefix: string) {
  const pattern = new RegExp(`^${prefix}_${TYPEID_SUFFIX}$`);
  return z.string().regex(pattern, `Expected an ID starting with ${prefix}_`);
}

export const eventNameSchema = z
  .string()
  .max(EVENT_NAME_MAX_LENGTH, `Event name must be at most ${EVENT_NAME_MAX_LENGTH} characters`)
  .regex(
    EVENT_NAME_PATTERN,
    'Event name must be lower case words separated by dots, for example guest.checkin.requested',
  );

/** Printable ASCII only: the value travels in an HTTP header and is shown in the console. */
const IDEMPOTENCY_KEY_CHARS = /^[\x20-\x7e]+$/;

/** An `Idempotency-Key` sent by a client (FR-22 #8, D-06). */
export const idempotencyKeySchema = z
  .string()
  .min(1, 'Idempotency key must not be empty')
  .max(
    IDEMPOTENCY_KEY_MAX_LENGTH,
    `Idempotency key must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
  )
  .regex(IDEMPOTENCY_KEY_CHARS, 'Idempotency key must be printable ASCII')
  .refine(
    (key) => !key.startsWith(DERIVED_IDEMPOTENCY_KEY_PREFIX),
    `Idempotency key must not start with "${DERIVED_IDEMPOTENCY_KEY_PREFIX}"`,
  );

/** SPEC §6.2 `source`. `label` is what the console and ledger show; never a secret. */
export const eventSourceSchema = z.strictObject({
  kind: z.enum(EVENT_SOURCE_KINDS),
  id: z.string().min(1).max(200).optional(),
  label: z.string().trim().min(1, 'Source label is required').max(200),
});
export type EventSource = z.infer<typeof eventSourceSchema>;

/** SPEC §6.2 `meta`. Unknown keys are refused so meta cannot become a side channel. */
/**
 * D-244: a Run flow or For each step's call. The gateway honours it only from a flow source: it
 * starts exactly this flow's live version, as a child of the calling run, and nothing else.
 */
export const eventCallSchema = z.strictObject({
  flowId: typeIdString('flw'),
  parentRunId: typeIdString('run'),
  parentStepId: typeIdString('stp'),
  /** The calling step's attempt (a manual retry starts new children, D-249). */
  attempt: z.number().int().min(1).max(1000),
  /** For each: the item's index in the list. */
  item: z.number().int().min(0).max(999).optional(),
  /** True when the caller waits: the child wakes it when it finishes (D-246). */
  wait: z.boolean(),
});
export type EventCall = z.infer<typeof eventCallSchema>;

export const eventMetaSchema = z.strictObject({
  replayOf: typeIdString('evt').optional(),
  fromRun: typeIdString('run').optional(),
  viaTurn: typeIdString('turn').optional(),
  conversationId: z.string().min(1).max(200).optional(),
  call: eventCallSchema.optional(),
  /**
   * D-322: a Playground message asking this agent to reply with its draft. Only the Playground
   * sets it, and a turn honours it only for a Playground conversation (`play-…`).
   */
  agentDraft: typeIdString('ag').optional(),
  /**
   * D-355: the inbox a channel message arrived in (`hubspot:<portalId>:<inboxId>`), so agents
   * limited to some inboxes answer only those.
   */
  inboxKey: z.string().regex(INBOX_KEY_PATTERN).optional(),
  /**
   * ADR 0009: set when a person chose "Run for real" for a test run. Absent, a test run simulates
   * changes to other systems. Means nothing on events that are not test traffic.
   */
  testEffects: z.literal('real').optional(),
});
export type EventMeta = z.infer<typeof eventMetaSchema>;

/** A JSON object payload. Deeper JSON rules (I-JSON, size) are enforced by the gateway. */
export const eventDataSchema = z.record(z.string(), z.unknown(), 'Data must be a JSON object');

/** One recorded check result (`ok: null` means skipped). */
export const eventCheckSchema = gatewayCheckSchema.extend({ k: z.enum(GATEWAY_CHECK_NAMES) });
export type EventCheck = z.infer<typeof eventCheckSchema>;

/** SPEC §6.2: a stored event as services, the API and the console see it. */
export const weirEventSchema = z.object({
  id: typeIdString('evt'),
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  /** ISO 8601 UTC with milliseconds. */
  ts: z.string(),
  name: eventNameSchema,
  data: eventDataSchema,
  source: eventSourceSchema,
  correlationId: typeIdString('cor'),
  causationId: typeIdString('evt').nullable(),
  hop: z.number().int().nonnegative(),
  status: z.enum(EVENT_STATUSES),
  reason: z.string().nullable(),
  checks: z.array(eventCheckSchema),
  contractId: typeIdString('ctr').nullable(),
  contractVersion: z.number().int().positive().nullable(),
  idempotencyKey: z.string().nullable(),
  test: z.boolean(),
  meta: eventMetaSchema,
});
export type WeirEvent = z.infer<typeof weirEventSchema>;

/** `pg_notify('ws:<workspaceId>', …)` payload for a stored event: IDs only, never data (D-77). */
export const eventNotificationSchema = z.object({
  t: z.literal('event'),
  id: typeIdString('evt'),
});
export type EventNotification = z.infer<typeof eventNotificationSchema>;

/** Postgres NOTIFY channel for a workspace's live updates (SPEC §7.2). */
export const workspaceChannel = (workspaceId: string): string => `ws:${workspaceId}`;
