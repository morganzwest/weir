// Step record (SPEC §6.4, FR-71, FR-78; D-99): one checkpointed attempt of a node in a run, as the
// engine stores it in `steps` and the Run page shows it.

import { z } from 'zod';
import { typeIdString } from './event';
import { NODE_TYPES } from './flow-graph';
import { sha256HexSchema } from './ledger';

export const STEP_STATUSES = [
  'running',
  'retrying',
  'waiting',
  'completed',
  'failed',
  'skipped',
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** Statuses after which a step never changes again (except a manual retry, FR-75). */
export const FINAL_STEP_STATUSES = [
  'completed',
  'failed',
  'skipped',
] as const satisfies readonly StepStatus[];

export const STEP_LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type StepLogLevel = (typeof STEP_LOG_LEVELS)[number];

export const STEP_LIMITS = { logMessageMax: 2000, maxLogs: 500, errorMax: 2000 } as const;

const isoInstant = z.iso.datetime({ offset: false });

/** One log line of a step. Messages never contain personal data or secrets (golden rule 8). */
export const stepLogSchema = z.strictObject({
  ts: isoInstant,
  level: z.enum(STEP_LOG_LEVELS),
  msg: z.string().max(STEP_LIMITS.logMessageMax),
});
export type StepLog = z.infer<typeof stepLogSchema>;

/** A chunk an agent step read, with its relevance (FR-52 score 0 to 1, D-122, D-125). */
export const stepRetrievedChunkSchema = z.strictObject({
  id: typeIdString('chk'),
  sourceId: typeIdString('ks'),
  title: z.string().max(500),
  score: z.number().min(0).max(1),
});
export type StepRetrievedChunk = z.infer<typeof stepRetrievedChunkSchema>;

/**
 * SPEC §6.4 `agent`: what an agent step used and spent (FR-44, FR-46, D-125). Usage (`tokensIn`,
 * `tokensOut`, `costMicroPence`, `calls`) is the sum over every attempt of the step, so a failed
 * attempt's spend is never lost; the other fields describe the latest model call.
 */
export const stepAgentSchema = z.strictObject({
  agentId: typeIdString('ag'),
  /** D-261: the agent version the step ran with; absent before versions began. */
  agentVersion: z.number().int().min(1).optional(),
  provider: z.string().min(1).max(50),
  model: z.string().min(1).max(200),
  temperature: z.number().min(0).max(2),
  promptHash: sha256HexSchema,
  retrievedChunkIds: z.array(typeIdString('chk')),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  /** SPEC `costGbp`, held as integer micro-pence (Appendix A mon#7, D-99). */
  costMicroPence: z.number().int().nonnegative(),
  /**
   * D-129: a model call had no price, so `costMicroPence` counts it at the price list's ceiling.
   * Absent when every call was priced.
   */
  costUnknown: z.literal(true).optional(),
  /** D-125: the chunks of `retrievedChunkIds` with source, title and score, for the Run page. */
  retrieved: z.array(stepRetrievedChunkSchema).max(20).optional(),
  /** D-125: model calls summed into the usage (one per attempt that reached the model). */
  calls: z.number().int().nonnegative().optional(),
  /** FR-48: the agent's own model, when the organisation's fallback model answered instead. */
  fallbackFrom: z
    .strictObject({ provider: z.string().min(1).max(50), model: z.string().min(1).max(200) })
    .optional(),
  /** FR-45: distinct personal values masked before the prompt left the tenant. */
  piiMasked: z.number().int().nonnegative().optional(),
});
export type StepAgent = z.infer<typeof stepAgentSchema>;

/** SPEC §6.4 step record. */
export const stepRecordSchema = z.strictObject({
  id: typeIdString('stp'),
  runId: typeIdString('run'),
  nodeId: z.string().min(1).max(64),
  /** The node name when the step ran: the checkpoint key (FR-64). */
  name: z.string().min(1).max(80),
  type: z.enum(NODE_TYPES),
  status: z.enum(STEP_STATUSES),
  attempt: z.number().int().min(1),
  startedAt: isoInstant,
  endedAt: isoInstant.nullable(),
  /** Rendered input the handler received (templates evaluated). */
  input: z.unknown(),
  /** Handler output; null until the step completes. */
  output: z.unknown(),
  /** Message of the last failed attempt, null when none. */
  error: z.string().max(STEP_LIMITS.errorMax).nullable(),
  /** True when a retry from a later step skipped this one and reused its output (FR-75). */
  memoised: z.boolean(),
  agent: stepAgentSchema.optional(),
  logs: z.array(stepLogSchema).max(STEP_LIMITS.maxLogs),
});
export type StepRecord = z.infer<typeof stepRecordSchema>;

/**
 * Idempotency key of a step's side effects (SPEC §7.3, ADR 0007). `firstAttempt` is the first
 * attempt of the current series: automatic retries share the key, a manual retry gets a new one.
 */
export const stepIdempotencyKey = (runId: string, nodeId: string, firstAttempt: number): string =>
  `${runId}:${nodeId}:${firstAttempt}`;

/**
 * Error of an attempt that got 409 after an earlier one with the same key may have reached the
 * service (ADR 0007). It is retried, and fails the step after the last attempt.
 */
export const STEP_CONFLICT_COPY =
  'The service answered 409: an earlier attempt of this step may still be in progress or already done. Check the service for its result.';
