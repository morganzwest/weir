// Agent turns (SPEC FR-43, FR-45, FR-48, §6.6 `agent.turn`, §7.3 `agent.turn`, §10 `agent_turns`,
// D-24, D-123): the turn's lifecycle and outcomes, the job payload, what a turn retrieved, the
// fixed replies and how the inbound message and conversation are read from the triggering event.
// Shared by the router (gateway), the worker (engine) and the console (core, web).

import { z } from 'zod';
import { eventNameSchema, typeIdString } from './event';
import { PROVIDER_IDS } from './provider';

/** `queued` by the router, `running` once a worker claimed it, `completed` when it settled. */
export const AGENT_TURN_STATUSES = ['queued', 'running', 'completed'] as const;
export type AgentTurnStatus = (typeof AGENT_TURN_STATUSES)[number];

/**
 * What the turn did (FR-43, D-24, D-123): answered in text, called a contract that the gateway
 * accepted, called one the gateway blocked, stopped by the daily budget before the model was
 * called, failed (the model could not be reached or refused), or skipped (agent paused or deleted
 * after the event was routed, no reply needed, or a decision agent whose engine is off or has no
 * key, or whose rules did nothing).
 */
export const AGENT_TURN_ACTIONS = [
  'answered',
  'called_contract',
  'blocked',
  'over_budget',
  'failed',
  'skipped',
] as const;
export type AgentTurnAction = (typeof AGENT_TURN_ACTIONS)[number];

export const AGENT_TURN_LIMITS = {
  /** Characters of the inbound message stored on the turn and sent to the model. */
  messageChars: 4000,
  /** Characters of a reply (a conversation message holds at most 4,000, D-106). */
  replyChars: 4000,
  /** Characters of a stored reason (system copy only). */
  reasonChars: 1000,
  /** Chunks retrieved per turn (the prototype's top 3, plus one). */
  topK: 4,
  /** Earlier conversation messages sent with the prompt, oldest dropped first. */
  historyMessages: 20,
  /** Characters of the event details block in the prompt. */
  eventDetailsChars: 8000,
  /** Characters of one live record in the prompt (D-22). */
  liveRecordChars: 4000,
  /** Characters of a connector tool's result shown to the model (T7.10). */
  toolResultChars: 8000,
  /** D-267: characters of all tool results shown to the model in one turn. */
  toolResultTotalChars: 16_000,
  /** D-267: tool calls one turn can record (the highest per-agent limit). */
  toolCalls: 8,
} as const;

/**
 * A reply written live (D-272): `writing` while the model streams it into the conversation, `done`
 * once the conversation message replaced it, `discarded` when the stream failed part way (the
 * partial text is dropped and the turn's own fallback copy is sent instead). The partial text is
 * kept on the turn only while `writing`.
 */
export const REPLY_STREAM_STATES = ['writing', 'done', 'discarded'] as const;
export type ReplyStreamState = (typeof REPLY_STREAM_STATES)[number];

/** D-273: at most one live update of a reply being written per conversation in this time. */
export const REPLY_STREAM_THROTTLE_MS = 150;

/** `agent.turn` payload (SPEC §7.3 `{ agentId, eventId }` plus the queued turn, D-123). */
export const agentTurnJobSchema = z.strictObject({
  turnId: typeIdString('turn'),
  agentId: typeIdString('ag'),
  eventId: typeIdString('evt'),
});
export type AgentTurnJob = z.infer<typeof agentTurnJobSchema>;

/** D-317: the most characters of a passage's text a turn keeps (chunks are about 2,000). */
export const RETRIEVED_TEXT_MAX = 6000;

/**
 * One thing a turn read (FR-52 chunks with their score, D-22 live records by reference). D-317:
 * a chunk also keeps the text the model was given (PII-masked, as in the prompt), its source's
 * name and its document's title, so the conversation drawer can show what was read after the
 * source changes or is removed. Turns before D-317 have none of the three.
 */
export const agentTurnRetrievedSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chunk'),
    chunkId: typeIdString('chk'),
    sourceId: typeIdString('ks'),
    title: z.string().max(500),
    score: z.number().min(0).max(1),
    text: z.string().max(RETRIEVED_TEXT_MAX).optional(),
    sourceName: z.string().max(200).optional(),
    documentTitle: z.string().max(500).optional(),
  }),
  z.strictObject({
    kind: z.literal('live'),
    sourceId: typeIdString('ks'),
    /** `live:<key>`: the record looked up (D-22). Tenant data, never on the ledger. */
    ref: z.string().max(300),
  }),
]);
export type AgentTurnRetrieved = z.infer<typeof agentTurnRetrievedSchema>;
export const agentTurnRetrievedListSchema = z.array(agentTurnRetrievedSchema).max(50);

/**
 * One tool call of a turn, in the order made (D-267): a connector tool answered in the turn
 * (`ok`, `failed`) or a contract event for a flow (`published`), or a call the gateway refused
 * (`blocked`). `unknown` is a connector tool call that may have gone through without Weir having its
 * result (ADR 0008). References only: never the arguments or the result (D-95).
 */
export const agentTurnToolCallSchema = z.strictObject({
  contract: eventNameSchema,
  version: z.number().int().min(1).nullable(),
  /** The contract event; null when the gateway refused the input before storing one. */
  callEventId: typeIdString('evt').nullable(),
  /** D-309: `jev` is the built-in Ask Jev contract, answered by Jev in the turn. */
  kind: z.enum(['connector', 'event', 'jev']),
  outcome: z.enum(['ok', 'failed', 'blocked', 'published', 'unknown']),
  /** Connector calls: how long the tool took. */
  latencyMs: z.number().int().min(0).optional(),
  /** The error code of a call without a result (`McpError.code` for most). */
  code: z.string().max(60).optional(),
});
export type AgentTurnToolCall = z.infer<typeof agentTurnToolCallSchema>;
export const agentTurnToolCallListSchema = z
  .array(agentTurnToolCallSchema)
  .max(AGENT_TURN_LIMITS.toolCalls);

/** `agent_turns.tool_calls` as stored; anything unreadable reads as no calls. */
export function readTurnToolCalls(value: unknown): AgentTurnToolCall[] {
  const parsed = agentTurnToolCallListSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** What every stored call of an undecided turn keeps: `text` is the model's words with the call. */
const progressCallFields = {
  text: z.string().max(AGENT_TURN_LIMITS.replyChars).nullable(),
  /** Who answers the call: the connection's name, or Jev. */
  source: z.string().max(200),
};

/**
 * One connector tool or Ask Jev call of a turn that has not decided yet (ADR 0008). `calling` is
 * saved with the contract event, before the tool is called, so a later attempt that finds it
 * cannot know whether the tool ran; `not_applied` failed before it reached the tool and may be
 * called again; `done` has its result. The arguments are the contract event's, recognised by
 * `argsHash` (SHA-256 of their canonical JSON), and are not copied here.
 *
 * `text`, `result` and `reason` may hold personal data. dsar_scrub() and retention_scrub() empty
 * them by name: a new field with free text must be added there too.
 */
const agentTurnProgressCallSchema = z.discriminatedUnion('state', [
  z.strictObject({
    ...progressCallFields,
    state: z.enum(['calling', 'not_applied']),
    contract: eventNameSchema,
    version: z.number().int().min(1).nullable(),
    callEventId: typeIdString('evt'),
    kind: z.enum(['connector', 'jev']),
    argsHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    ...progressCallFields,
    state: z.literal('done'),
    record: agentTurnToolCallSchema,
    /** Why there is no result; null when there is one. */
    reason: z.string().max(AGENT_TURN_LIMITS.reasonChars).nullable(),
    /** The result as the model reads it, cut to the turn's room and not yet masked. */
    result: z.string().nullable(),
    /** What the result counts against the turn's tool result text (D-267). */
    resultChars: z.number().int().min(0),
  }),
]);
export type AgentTurnProgressCall = z.infer<typeof agentTurnProgressCallSchema>;

/**
 * `agent_turns.tool_progress` (ADR 0008): the tool calls of a turn that has not decided, and the
 * usage of the model calls that led to them, so a retried job continues from here. Emptied when
 * the turn's decision is saved.
 */
const agentTurnProgressSchema = z.strictObject({
  provider: z.enum(PROVIDER_IDS),
  model: z.string().min(1).max(200),
  fallback: z.boolean(),
  tokensIn: z.number().int().min(0),
  tokensOut: z.number().int().min(0),
  costMicroPence: z.number().int().min(0),
  costUnknown: z.boolean(),
  /** The cost of the newest model call: what the next one costs at least (D-267). */
  lastCallCost: z.number().int().min(0),
  calls: z.array(agentTurnProgressCallSchema).min(1).max(AGENT_TURN_LIMITS.toolCalls),
});
export type AgentTurnProgress = z.infer<typeof agentTurnProgressSchema>;

/** `agent_turns.tool_progress` as stored; anything unreadable reads as no progress. */
export function readTurnProgress(value: unknown): AgentTurnProgress | null {
  const parsed = agentTurnProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Fixed copy of the turn runtime (D-24, D-123). British English, no em dashes. */
export const AGENT_TURN_COPY = {
  /** D-24: a contract call the gateway refused, or an agent at its daily budget. */
  fallbackReply: "I'm not able to do that here, so I've let the team know.",
  /** A contract call the gateway accepted, when the model wrote no reply of its own. */
  calledReply: "Thanks, I've passed this to the team. I'll update you here as soon as I hear back.",
  /** The model answered with neither text nor a contract call. */
  emptyReply: "Sorry, I couldn't find an answer to that. Could you tell me a little more?",
  /** The model could not be reached (after retries and the fallback model) or refused. */
  failedReply: "Sorry, I can't reply right now. Please try again in a few minutes.",
  /** T7.10: a connector tool the agent called failed, so it has nothing to answer from. */
  toolFailedReply: "Sorry, I couldn't check that just now, so I've let the team know.",
  reasons: {
    paused: 'The agent is paused.',
    /** D-307: a Jev whose engine is turned off (it is paused as well; this is the guard). */
    engineOff: 'Jev is turned off in Settings > Model providers.',
    /** D-309: Jev is set up without an API key (the 0059 backfill). */
    engineNeedsKey: 'Jev needs an API key. Add one in Settings > Model providers.',
    deleted: 'The agent was deleted.',
    /** ADR 0006 section 6: the turn was unfinished in a backup that was restored. */
    restored: 'Cancelled after a restore.',
    overBudget: 'Daily budget reached.',
    notConnected: (provider: string) =>
      `${provider} is not connected. Connect it in Settings > Model providers.`,
    /** ADR 0008: the tool may or may not have run, and Weir has no result. */
    resultUnknown: (contract: string) =>
      `No result was saved for the call to ${contract}, so it is not known whether it went through. Check the connected system before repeating it.`,
    /** ADR 0008: a retried turn may no longer make a call that never reached the tool. */
    notCalled: (contract: string) =>
      `${contract} was not called, because the agent could no longer make the call when the turn was retried.`,
    unknownTool: 'The model asked for a tool that is not a contract.',
    /** D-325: an email that needed no answer (an automatic reply, a thank-you, colleagues). */
    noReply: 'The email needed no reply, so nothing was sent.',
  },
} as const;

/**
 * D-325: what an agent writes, by email only, when the newest email needs no answer at all (an
 * automatic reply, a closing thank-you, a message between colleagues). Nothing is sent.
 */
export const NO_REPLY_MARK = '[no reply]';

/** D-325: the reply is the no-reply mark (case, spaces and a full stop aside). */
export function isNoReply(reply: string | null | undefined): boolean {
  if (!reply) return false;
  return reply.trim().replace(/\.$/, '').trim().toLowerCase() === NO_REPLY_MARK;
}

/**
 * The channel conversation an event belongs to (SPEC §6.2 `meta.conversationId`, or the
 * prototype's `data.conversationId`, agents-pages §2.3), or null.
 */
export function conversationIdOf(event: {
  data: Record<string, unknown>;
  meta: { conversationId?: string | undefined };
}): string | null {
  const candidate = event.meta.conversationId ?? event.data.conversationId;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length >= 1 && trimmed.length <= 200 ? trimmed : null;
}

/** The guest's words (`data.message`, agents-pages §2.3), cut to the stored length, or null. */
export function inboundMessageOf(data: Record<string, unknown>): string | null {
  const message = data.message;
  if (typeof message !== 'string') return null;
  const trimmed = message.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, AGENT_TURN_LIMITS.messageChars);
}
