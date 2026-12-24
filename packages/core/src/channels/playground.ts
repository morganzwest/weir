// The agent Playground (SPEC FR-46, prototype agents-pages §2.3, D-07, D-27, D-124): chat as a guest
// on the real bus. A message is published through gateway.publish() (golden rule 2) as
// `guest.message.received` from a `channel` source that names the signed-in person who typed it
// (D-78 as amended by D-124), so routing (FR-23), the agent turn (FR-43), contract calls and flows
// run exactly as for a real guest. The log is read back from the conversation's events, turns,
// runs, approval steps and replies. Guest words never reach logs, spans or the ledger (D-95).

import { randomBytes } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  type AgentId,
  agentDrafts,
  agents,
  agentTurns,
  type ChunkId,
  type CorrelationId,
  conversationMessages,
  type EventId,
  isId,
  type KnowledgeSourceId,
  knowledgeChunks,
  knowledgeSources,
  type RunId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type GatewayDeps, publish, systemClock } from '@weir/gateway';
import {
  AGENT_DRAFT_COPY,
  type AgentTurnRetrieved,
  agentTurnRetrievedListSchema,
  Conflict,
  conversationIdSchema,
  eventSourceSchema,
  GUEST_MESSAGE_EVENT,
  guestMessageData,
  NotFound,
  PLAYGROUND_CHANNEL_LABELS,
  PLAYGROUND_SOURCE_LABEL,
  playgroundMessageSchema,
  readJevMatch,
  readTurnToolCalls,
  ValidationFailed,
  type WeirEvent,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  buildPlaygroundLog,
  type LogChunk,
  type LogInboundEvent,
  type LogTurn,
  type PlaygroundItem,
  type PlaygroundTurnDetail,
} from './playground-log';
import { claimConversation } from './webchat';

const { events, runs, flows, steps } = schema;

/** Who uses the Playground: the console request's tenant, role and signed-in user. */
export interface PlaygroundUser {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
  user: { id: string };
}

/** Copy of the Playground's refusals (prototype agents-pages §2.3). */
export const PLAYGROUND_COPY = {
  paused: 'Agent is paused',
  pausedHint: 'Activate it to test in the playground.',
} as const;

const AGENT_NOT_FOUND = 'Agent not found.';

/** `play-` and 22 random base64url characters (D-124). */
export function newPlaygroundConversationId(): string {
  return `play-${randomBytes(16).toString('base64url')}`;
}

function context(person: PlaygroundUser, permission: 'events:send' | 'events:read') {
  authorize(person, permission);
  const workspaceId = person.workspace.id;
  if (!person.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

async function loadAgent(tenant: TenantCtx, workspaceId: WorkspaceId, agentId: string) {
  if (!isId('ag', agentId)) throw new NotFound(AGENT_NOT_FOUND);
  const [agent] = await withTenant(tenant, (tx) =>
    tx
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(
        and(
          eq(agents.id, agentId as AgentId),
          eq(agents.workspaceId, workspaceId),
          isNull(agents.deletedAt),
        ),
      ),
  );
  if (!agent) throw new NotFound(AGENT_NOT_FOUND);
  return agent;
}

async function hasDraft(tenant: TenantCtx, workspaceId: WorkspaceId, agentId: AgentId) {
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select({ agentId: agentDrafts.agentId })
      .from(agentDrafts)
      .where(and(eq(agentDrafts.agentId, agentId), eq(agentDrafts.workspaceId, workspaceId))),
  );
  return row !== undefined;
}

export interface SentPlaygroundMessage {
  conversationId: string;
  correlationId: string;
  event: Pick<WeirEvent, 'id' | 'status' | 'reason'>;
  accepted: boolean;
}

/**
 * Publishes a Playground message to agent `agentId`'s workspace (FR-46, D-124). Needs
 * `events:send`. Throws NotFound for an unknown agent, Conflict "Agent is paused" for a paused
 * one, ValidationFailed for a bad message and Conflict when the conversation is not this
 * person's. A blocked event is a result (`accepted: false`), not an error.
 */
export async function sendPlaygroundMessage(
  person: PlaygroundUser,
  agentId: string,
  input: unknown,
  deps: Partial<GatewayDeps> = {},
): Promise<SentPlaygroundMessage> {
  const workspaceId = context(person, 'events:send');
  // D-78: the session principal must be the tenant context's user and the source's ID.
  if (!isId('usr', person.user.id) || person.tenant.userId !== person.user.id) {
    throw new NotFound('Workspace not found.');
  }
  const userId = person.user.id as UserId;
  const parsed = playgroundMessageSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationFailed(
      'The message is not valid.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  const agent = await loadAgent(person.tenant, workspaceId, agentId);
  if (agent.status !== 'active') throw new Conflict(PLAYGROUND_COPY.paused);
  // D-322: the draft is chosen per message; without one there is nothing to try.
  if (parsed.data.useDraft && !(await hasDraft(person.tenant, workspaceId, agent.id))) {
    throw new Conflict(AGENT_DRAFT_COPY.notFound);
  }

  const conversationId = parsed.data.conversationId ?? newPlaygroundConversationId();

  const result = await span('playground.send', { orgId: person.tenant.orgId, workspaceId }, () =>
    publish(
      person.tenant,
      {
        workspaceId,
        name: GUEST_MESSAGE_EVENT,
        data: guestMessageData(conversationId, parsed.data.guest, parsed.data.message, {
          channel: PLAYGROUND_CHANNEL_LABELS[parsed.data.channel ?? 'webchat'],
          // Only an email has a subject line.
          subject: parsed.data.channel === 'email' ? parsed.data.subject : undefined,
        }),
        source: { kind: 'channel', id: userId, label: PLAYGROUND_SOURCE_LABEL },
        principal: { kind: 'session', userId },
        idempotencyBasis: {
          kind: 'channel',
          conversationId,
          clientMessageId: parsed.data.clientMessageId,
        },
        // D-322: only this agent replies with its draft; every other agent stays live.
        meta: { conversationId, ...(parsed.data.useDraft ? { agentDraft: agent.id } : {}) },
      },
      {
        ...deps,
        clock: deps.clock ?? systemClock,
        // D-130: the conversation's owner is checked inside the publish transaction.
        prepare: claimConversation(workspaceId, conversationId, userId),
      },
    ),
  );
  // A double submit is the same message: show the original.
  const event = result.duplicateOf
    ? { id: result.duplicateOf, status: 'accepted' as const, reason: null }
    : { id: result.event.id, status: result.event.status, reason: result.event.reason };
  return {
    conversationId,
    correlationId: result.event.correlationId,
    event,
    accepted: result.accepted || result.duplicateOf !== null,
  };
}

export interface PlaygroundConversation {
  conversationId: string;
  /** Null before the first message. */
  correlationId: string | null;
  items: PlaygroundItem[];
  typing: boolean;
  /** D-317: every completed reply's details (passages read, model, version, usage). */
  turns: PlaygroundTurnDetail[];
  /** Runs shown in the log (their touches refresh it). */
  runIds: string[];
}

const ROW_LIMIT = 500;

/** A reply an agent is writing into the conversation right now (D-272, D-273). */
export interface PlaygroundReplyDraft {
  turnId: string;
  agentName: string;
  /** The reply so far, unmasked; replaced by the log's reply once the turn settles. */
  text: string;
}

/** Replies being written in one conversation at a time (one per subscribed agent). */
const DRAFT_LIMIT = 10;

/** Rows read newest first (so a cap keeps the newest), put back in time order. */
const oldestFirst = <T>(rows: T[]): T[] => rows.reverse();

const empty = (conversationId: string): PlaygroundConversation => ({
  conversationId,
  correlationId: null,
  items: [],
  typing: false,
  turns: [],
  runIds: [],
});

/**
 * The Playground's log of a conversation (FR-46, D-124): every guest message in it and, for its
 * correlation, every agent turn, contract call, run, waiting approval and reply, each capped at
 * the newest `rowLimit` rows (500). Needs `events:read` and `runs:read`. An unknown conversation
 * is an empty log.
 */
export async function getPlaygroundConversation(
  reader: PlaygroundUser,
  conversationId: string,
  options: { rowLimit?: number } = {},
): Promise<PlaygroundConversation> {
  const rowLimit = options.rowLimit ?? ROW_LIMIT;
  const workspaceId = context(reader, 'events:read');
  authorize(reader, 'runs:read');
  if (!conversationIdSchema.safeParse(conversationId).success) return empty(conversationId);

  return span('playground.conversation', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const inboundRows = await tx
        .select({
          id: events.id,
          ts: events.ts,
          status: events.status,
          reason: events.reason,
          data: events.data,
          source: events.source,
          correlationId: events.correlationId,
        })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, workspaceId),
            sql`${events.meta} ? 'conversationId'`,
            sql`${events.meta}->>'conversationId' = ${conversationId}`,
            sql`${events.source}->>'kind' = 'channel'`,
          ),
        )
        .orderBy(desc(events.ts), desc(events.id))
        .limit(rowLimit)
        .then(oldestFirst);
      // The newest guest message names the conversation's current correlation.
      const last = inboundRows.at(-1);
      if (!last) return empty(conversationId);
      const correlationId: CorrelationId = last.correlationId;

      const inbound: LogInboundEvent[] = inboundRows.map((row) => {
        eventSourceSchema.parse(row.source);
        const message = row.data.message;
        const guestName = row.data.guestName;
        return {
          id: row.id,
          ts: row.ts,
          status: row.status,
          reason: row.reason,
          message: typeof message === 'string' ? message : '',
          guestName: typeof guestName === 'string' ? guestName : null,
        };
      });

      const turnRows = await tx
        .select({
          id: agentTurns.id,
          eventId: agentTurns.eventId,
          agentId: agentTurns.agentId,
          agentName: agents.name,
          status: agentTurns.status,
          action: agentTurns.action,
          createdAt: agentTurns.createdAt,
          startedAt: agentTurns.startedAt,
          endedAt: agentTurns.endedAt,
          retrieved: agentTurns.retrieved,
          contractName: agentTurns.contractName,
          callEventId: agentTurns.callEventId,
          toolCalls: agentTurns.toolCalls,
          reason: agentTurns.reason,
          reply: agentTurns.reply,
          streamState: agentTurns.streamState,
          model: agentTurns.model,
          tokensIn: agentTurns.tokensIn,
          tokensOut: agentTurns.tokensOut,
          costMicroPence: agentTurns.costMicroPence,
          jevMatch: agentTurns.jevMatch,
          agentVersion: agentTurns.agentVersion,
          provider: agentTurns.provider,
          piiMasked: agentTurns.piiMasked,
        })
        .from(agentTurns)
        .innerJoin(agents, eq(agents.id, agentTurns.agentId))
        .where(
          and(eq(agentTurns.workspaceId, workspaceId), eq(agentTurns.correlationId, correlationId)),
        )
        .orderBy(desc(agentTurns.createdAt), desc(agentTurns.id))
        .limit(rowLimit)
        .then(oldestFirst);
      const retrievedOf = new Map(
        turnRows.map((row) => {
          const parsed = agentTurnRetrievedListSchema.safeParse(row.retrieved);
          return [row.id, parsed.success ? parsed.data : []] as const;
        }),
      );
      const knowledge = await knowledgeLookup(tx, workspaceId, [...retrievedOf.values()].flat());
      const turns: LogTurn[] = turnRows.map((row) => {
        const retrieved = retrievedOf.get(row.id) ?? [];
        return {
          id: row.id,
          eventId: row.eventId,
          agentId: row.agentId,
          agentName: row.agentName,
          status: row.status,
          action: row.action,
          createdAt: row.createdAt,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          chunks: retrieved.flatMap((r) => (r.kind === 'chunk' ? [logChunk(r, knowledge)] : [])),
          live: retrieved.flatMap((r) =>
            r.kind === 'live'
              ? [{ sourceName: knowledge.sourceNames.get(r.sourceId) ?? null, ref: r.ref }]
              : [],
          ),
          contractName: row.contractName,
          callEventId: row.callEventId,
          toolCalls: readTurnToolCalls(row.toolCalls),
          reason: row.reason,
          reply: row.reply,
          model: row.model,
          tokens: row.tokensIn + row.tokensOut,
          tokensIn: row.tokensIn,
          tokensOut: row.tokensOut,
          costMicroPence: row.costMicroPence,
          rule: readJevMatch(row.jevMatch),
          streamDiscarded: row.streamState === 'discarded',
          agentVersion: row.agentVersion,
          provider: row.provider,
          piiMasked: row.piiMasked,
        };
      });

      // D-267: every call of every turn, for blocked reasons.
      const callIds = [
        ...new Set(
          turns.flatMap((t) => [
            ...(t.callEventId ? [t.callEventId] : []),
            ...t.toolCalls.flatMap((c) => (c.callEventId ? [c.callEventId] : [])),
          ]),
        ),
      ];
      const callRows =
        callIds.length === 0
          ? []
          : await tx
              .select({ id: events.id, status: events.status, reason: events.reason })
              .from(events)
              .where(
                and(eq(events.workspaceId, workspaceId), inArray(events.id, callIds as EventId[])),
              );

      const runRows = await tx
        .select({
          id: runs.id,
          eventId: runs.eventId,
          flowName: flows.name,
          status: runs.status,
          error: runs.error,
          createdAt: runs.createdAt,
          endedAt: runs.endedAt,
        })
        .from(runs)
        .innerJoin(flows, eq(flows.id, runs.flowId))
        .where(and(eq(runs.workspaceId, workspaceId), eq(runs.correlationId, correlationId)))
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(rowLimit)
        .then(oldestFirst);
      const runIds = runRows.map((r) => r.id);
      const waiting = runRows.filter((r) => r.status === 'waiting').map((r) => r.id);
      const approvals =
        waiting.length === 0
          ? []
          : await tx
              .select({ runId: steps.runId, stepName: steps.name, startedAt: steps.startedAt })
              .from(steps)
              .where(
                and(
                  eq(steps.workspaceId, workspaceId),
                  inArray(steps.runId, waiting as RunId[]),
                  eq(steps.type, 'approval'),
                  eq(steps.status, 'waiting'),
                ),
              );
      const runMessages = await tx
        .select({
          id: conversationMessages.id,
          runId: conversationMessages.runId,
          text: conversationMessages.body,
          sentAt: conversationMessages.sentAt,
        })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.workspaceId, workspaceId),
            eq(conversationMessages.conversationId, conversationId),
            eq(conversationMessages.direction, 'outbound'),
            sql`${conversationMessages.runId} is not null`,
          ),
        )
        .orderBy(desc(conversationMessages.sentAt), desc(conversationMessages.id))
        .limit(rowLimit)
        .then(oldestFirst);

      const log = buildPlaygroundLog({
        inbound,
        turns,
        events: callRows,
        runs: runRows,
        approvals,
        runMessages: runMessages.flatMap((m) =>
          m.runId ? [{ id: m.id, runId: m.runId, text: m.text, sentAt: m.sentAt }] : [],
        ),
      });
      return { conversationId, correlationId, ...log, runIds };
    }),
  );
}

interface KnowledgeLookup {
  sourceNames: ReadonlyMap<string, string>;
  /** Chunks that still exist, for turns before D-317 kept no text. */
  chunkText: ReadonlyMap<string, string>;
}

/**
 * D-317: the names of the sources the turns read, and the current text of chunks whose turn kept
 * none (turns before D-317). Removed sources keep their names; removed chunks have no text.
 */
async function knowledgeLookup(
  tx: Tx,
  workspaceId: WorkspaceId,
  retrieved: readonly AgentTurnRetrieved[],
): Promise<KnowledgeLookup> {
  const sourceIds = [...new Set(retrieved.map((r) => r.sourceId))];
  const missing = [
    ...new Set(
      retrieved.flatMap((r) => (r.kind === 'chunk' && r.text === undefined ? [r.chunkId] : [])),
    ),
  ];
  const sourceRows =
    sourceIds.length === 0
      ? []
      : await tx
          .select({ id: knowledgeSources.id, name: knowledgeSources.name })
          .from(knowledgeSources)
          .where(
            and(
              eq(knowledgeSources.workspaceId, workspaceId),
              inArray(knowledgeSources.id, sourceIds as KnowledgeSourceId[]),
            ),
          );
  const chunkRows =
    missing.length === 0
      ? []
      : await tx
          .select({ id: knowledgeChunks.id, text: knowledgeChunks.text })
          .from(knowledgeChunks)
          .where(
            and(
              eq(knowledgeChunks.workspaceId, workspaceId),
              inArray(knowledgeChunks.id, missing as ChunkId[]),
            ),
          );
  return {
    sourceNames: new Map(sourceRows.map((r) => [r.id, r.name])),
    chunkText: new Map(chunkRows.map((r) => [r.id, r.text.trim()])),
  };
}

/** D-317: a chunk as the drawer shows it, with the kept text or, failing that, the text now. */
function logChunk(
  r: Extract<AgentTurnRetrieved, { kind: 'chunk' }>,
  knowledge: KnowledgeLookup,
): LogChunk {
  const now = r.text === undefined ? knowledge.chunkText.get(r.chunkId) : undefined;
  return {
    title: r.title,
    score: r.score,
    chunkId: r.chunkId,
    sourceId: r.sourceId,
    sourceName: r.sourceName ?? knowledge.sourceNames.get(r.sourceId) ?? null,
    documentTitle: r.documentTitle ?? null,
    text: r.text ?? now ?? null,
    textFrom: r.text !== undefined ? 'turn' : now !== undefined ? 'source' : null,
  };
}

/**
 * The replies agents are writing into a Playground conversation right now (D-272, D-273): the
 * text so far of each turn still running with a reply being written, oldest first. The console
 * reads it whenever the `replies` topic touches one of the conversation's turns, at most a few
 * times a second. Needs `events:read` and `runs:read`, as the log.
 */
export async function getPlaygroundReplyDrafts(
  reader: PlaygroundUser,
  conversationId: string,
): Promise<{ drafts: PlaygroundReplyDraft[] }> {
  const workspaceId = context(reader, 'events:read');
  authorize(reader, 'runs:read');
  if (!conversationIdSchema.safeParse(conversationId).success) return { drafts: [] };
  return span('playground.reply_drafts', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      // agent_turns_conversation_idx
      const rows = await tx
        .select({ turnId: agentTurns.id, agentName: agents.name, text: agentTurns.streamText })
        .from(agentTurns)
        .innerJoin(agents, eq(agents.id, agentTurns.agentId))
        .where(
          and(
            eq(agentTurns.workspaceId, workspaceId),
            eq(agentTurns.conversationId, conversationId),
            eq(agentTurns.streamState, 'writing'),
            ne(agentTurns.status, 'completed'),
          ),
        )
        .orderBy(asc(agentTurns.createdAt), asc(agentTurns.id))
        .limit(DRAFT_LIMIT);
      return {
        drafts: rows.flatMap((row) =>
          row.text ? [{ turnId: row.turnId, agentName: row.agentName, text: row.text }] : [],
        ),
      };
    }),
  );
}
