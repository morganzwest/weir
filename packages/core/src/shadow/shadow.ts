// Shadow mode (D-320): replay a HubSpot ticket conversation that people handled against an agent,
// and show the team's replies beside what the agent would have written.
//
// - "Shadow a ticket" (agents:write) reads the ticket's conversation through the workspace's
//   HubSpot connection (read only: nothing is written to HubSpot), stores the thread with a new
//   `shadow_runs` row and queues one `agent.shadow_run` job in the same transaction (D-103). The
//   engine replays it in test mode (D-288) and settles it.
// - "Run again" (agents:write) copies a run's thread into a new run, optionally for another saved
//   agent version, without reading HubSpot again.
// - Reading a run needs the agent read every member has plus `events:read`, as the conversation
//   drawer (D-317): the run holds guest messages.
// - "Change verdict" (agents:write) records who changed which reply's verdict and appends
//   `agent.shadow_verdict_changed` (the message number and the two verdicts, no text).
//
// Thread text, replies and whys never reach the ledger, logs or spans (IDs and counts only).

import { authorize } from '@weir/auth/authz';
import {
  type AgentId,
  agentDrafts,
  agents,
  agentVersions,
  type HubspotConnectionId,
  hubspotConnections,
  isId,
  type JobQueue,
  jobQueue,
  newId,
  type ShadowBatchId,
  type ShadowRunId,
  shadowRuns,
  startJobQueue,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  getHubspotThread,
  getHubspotTicket,
  getOriginalMessageText,
  HubspotAuthError,
  type HubspotMessage,
  hubspotLinks,
  IntegrationHttpError,
  isTruncatedMessage,
  listThreadMessages,
  listTicketThreads,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  Conflict,
  type LlmAgentSnapshot,
  NotFound,
  type OverrideShadowVerdictInput,
  overrideShadowVerdictSchema,
  parseShadowTicketRef,
  QUEUE_NAMES,
  type RerunShadowInput,
  readShadowResults,
  readShadowThread,
  rerunShadowSchema,
  SHADOW_COPY,
  SHADOW_LIMITS,
  type ShadowResult,
  type ShadowRunStatus,
  type ShadowTally,
  type ShadowThreadMessage,
  type StartShadowRunInput,
  shadowChannel,
  shadowExchanges,
  shadowGuestCount,
  shadowTally,
  shadowVerdict,
  startShadowRunSchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type AgentActor, assertAgentAccess } from '../agents/access';
import { agentDraftForRun } from '../agents/draft-store';
import { parseInput } from '../flows/access';
import { type HubspotPollDeps, openReader } from '../integrations/hubspot-read';
import { shadowThreadFromHubspot, withoutNul } from './thread';

/** A queued or running run older than this no longer blocks the same ticket for the agent. */
export const SHADOW_RUN_STALE_MS = 2 * 3_600_000;

export interface ShadowDeps {
  /** Job producer for `agent.shadow_run`. Default: the shared pg-boss client. */
  queue?: JobQueue;
  now?: () => Date;
}

/** Reading HubSpot: the vault and HubSpot app (token renewal), and fakes in tests. */
export type ShadowHubspotDeps = Pick<HubspotPollDeps, 'vault' | 'oauth' | 'fetch' | 'baseUrl'>;

/** One guest message of a run, with the team's reply and the agent's result once written. */
export interface ShadowExchangeView {
  index: number;
  guest: { text: string; at: string };
  team: { text: string; at: string; author: string | null } | null;
  result: ShadowResult | null;
}

export interface ShadowRunView {
  id: string;
  agentId: string;
  agentName: string;
  /**
   * The version replayed, or null for the newest when it ran. For a draft run (D-322), the live
   * version the draft was started from.
   */
  agentVersion: number | null;
  /** D-322: the run replayed the agent's draft. */
  draft: boolean;
  /** The agent's newest version now (the picker's "live"). */
  liveVersion: number | null;
  /** D-322: the agent has a draft now (the picker lists it). */
  hasDraft: boolean;
  /** D-323: the batch the run belongs to, or null. */
  batchId: string | null;
  status: ShadowRunStatus;
  reason: string | null;
  title: string;
  ticketId: string | null;
  threadId: string;
  /** The ticket (or the inbox thread) in HubSpot, when the connection is still there. */
  hubspotUrl: string | null;
  guestName: string | null;
  handledBy: string | null;
  channel: string;
  total: number;
  tally: ShadowTally;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** Earliest and latest message, for "12 to 13 Dec". */
  firstAt: string | null;
  lastAt: string | null;
  exchanges: ShadowExchangeView[];
}

const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

function assertRunId(id: string): asserts id is ShadowRunId {
  if (!isId('shr', id)) throw new NotFound(SHADOW_COPY.notFound);
}

/** Reading a run shows guest messages: the conversation drawer's `events:read` too (D-317). */
export function assertRead(actor: AgentActor, workspaceId: WorkspaceId): void {
  assertAgentAccess(actor, workspaceId);
  authorize(actor, 'events:read');
}

export async function readLlmAgent(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const [row] = await tx
    .select({
      id: agents.id,
      name: agents.name,
      kind: agents.kind,
      version: sql<
        number | null
      >`(select max(${agentVersions.version}) from ${agentVersions} where ${agentVersions.agentId} = ${agents.id})`,
    })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  if (!row) throw new NotFound(AGENT_COPY.notFound);
  if (row.kind !== 'llm') throw new Conflict(SHADOW_COPY.notModel);
  return { ...row, version: row.version === null ? null : Number(row.version) };
}

async function assertVersion(tx: Tx, agentId: AgentId, version: number | undefined) {
  if (version === undefined) return;
  const [row] = await tx
    .select({ version: agentVersions.version })
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.version, version)));
  if (!row) throw new NotFound(SHADOW_COPY.versionMissing);
}

/**
 * The version a run replays: a saved version (checked), the live one (null) or, with `draft`, the
 * agent's draft frozen now with the live version it was started from (D-322).
 */
export async function versionChoice(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  choice: { agentVersion?: number | undefined; draft?: boolean | undefined },
): Promise<{ agentVersion: number | null; draftSnapshot: LlmAgentSnapshot | null }> {
  if (choice.draft) {
    const draft = await agentDraftForRun(tx, workspaceId, agentId);
    if (!draft) throw new NotFound(SHADOW_COPY.draftMissing);
    return { agentVersion: draft.baseVersion, draftSnapshot: draft.snapshot };
  }
  await assertVersion(tx, agentId, choice.agentVersion);
  return { agentVersion: choice.agentVersion ?? null, draftSnapshot: null };
}

export function toShadowRunView(
  row: typeof shadowRuns.$inferSelect,
  agent: { name: string; version: number | null; hasDraft: boolean },
  uiDomain: string | null,
): ShadowRunView {
  const thread = readShadowThread(row.thread);
  const results = readShadowResults(row.results);
  const byIndex = new Map(results.map((r) => [r.index, r] as const));
  const times = thread.map((m) => m.at).sort();
  const hubspotUrl =
    uiDomain && row.portalId
      ? row.ticketId
        ? hubspotLinks.ticket(uiDomain, row.portalId, row.ticketId)
        : hubspotLinks.thread(uiDomain, row.portalId, row.threadId)
      : null;
  return {
    id: row.id,
    agentId: row.agentId,
    agentName: agent.name,
    agentVersion: row.agentVersion,
    draft: row.draftSnapshot !== null,
    liveVersion: agent.version,
    hasDraft: agent.hasDraft,
    batchId: row.batchId,
    status: row.status,
    reason: row.reason,
    title: row.title,
    ticketId: row.ticketId,
    threadId: row.threadId,
    hubspotUrl,
    guestName: row.guestName,
    handledBy: row.handledBy,
    channel: row.channel,
    total: row.total,
    tally: shadowTally(results),
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    costMicroPence: row.costMicroPence,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    firstAt: times[0] ?? null,
    lastAt: times.at(-1) ?? null,
    exchanges: shadowExchanges(thread).map((e) => ({
      index: e.index,
      guest: { text: e.guest.text, at: e.guest.at },
      team: e.team,
      result: byIndex.get(e.index) ?? null,
    })),
  };
}

async function loadView(tx: Tx, workspaceId: WorkspaceId, id: ShadowRunId): Promise<ShadowRunView> {
  const [row] = await tx
    .select()
    .from(shadowRuns)
    .where(and(eq(shadowRuns.id, id), eq(shadowRuns.workspaceId, workspaceId)));
  if (!row) throw new NotFound(SHADOW_COPY.notFound);
  const [agent] = await tx
    .select({
      name: agents.name,
      version: sql<
        number | null
      >`(select max(${agentVersions.version}) from ${agentVersions} where ${agentVersions.agentId} = ${agents.id})`,
      hasDraft: sql<boolean>`exists (select 1 from ${agentDrafts} where ${agentDrafts.agentId} = ${agents.id})`,
    })
    .from(agents)
    .where(eq(agents.id, row.agentId));
  const [connection] = row.connectionId
    ? await tx
        .select({ uiDomain: hubspotConnections.uiDomain })
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, row.connectionId))
    : [];
  return toShadowRunView(
    row,
    {
      name: agent?.name ?? 'Agent',
      version:
        agent?.version === null || agent?.version === undefined ? null : Number(agent.version),
      hasDraft: agent?.hasDraft === true,
    },
    connection?.uiDomain ?? null,
  );
}

export interface NewRun {
  agentId: AgentId;
  agentVersion: number | null;
  /** D-322: the draft replayed, frozen now; null for a saved version. */
  draftSnapshot: LlmAgentSnapshot | null;
  /** D-323: the batch the run belongs to. */
  batchId: ShadowBatchId | null;
  connectionId: HubspotConnectionId | null;
  portalId: string | null;
  ticketId: string | null;
  threadId: string;
  sourceRunId: ShadowRunId | null;
  title: string;
  guestName: string | null;
  handledBy: string | null;
  channel: ReturnType<typeof shadowChannel>;
  thread: ShadowThreadMessage[];
}

/** Inserts the run and sends its job in the same transaction (D-103). */
export async function queueRun(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  run: NewRun,
  queue: JobQueue,
): Promise<ShadowRunId> {
  const id = newId('shr');
  const { draftSnapshot, ...rest } = run;
  await tx.insert(shadowRuns).values({
    id,
    orgId: tenant.orgId,
    workspaceId,
    ...rest,
    draftSnapshot: draftSnapshot as unknown as Record<string, unknown> | null,
    total: shadowGuestCount(run.thread),
    requestedBy: userOf(tenant),
  });
  const job = await queue.send(
    tx,
    QUEUE_NAMES.agentShadowRun,
    { orgId: tenant.orgId, workspaceId, agentId: run.agentId, shadowRunId: id },
    { singletonKey: id },
  );
  if (job === null) throw new Conflict(SHADOW_COPY.alreadyRunning);
  return id;
}

/** The same ticket is already being replayed for this agent (and is not stale). */
export async function assertNotRunning(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  threadId: string,
  now: Date,
): Promise<void> {
  const since = new Date(now.getTime() - SHADOW_RUN_STALE_MS).toISOString();
  const [busy] = await tx
    .select({ id: shadowRuns.id })
    .from(shadowRuns)
    .where(
      and(
        eq(shadowRuns.workspaceId, workspaceId),
        eq(shadowRuns.agentId, agentId),
        eq(shadowRuns.threadId, threadId),
        inArray(shadowRuns.status, ['queued', 'running']),
        sql`${shadowRuns.updatedAt} > ${since}::timestamptz`,
      ),
    )
    .limit(1);
  if (busy) throw new Conflict(SHADOW_COPY.alreadyRunning);
}

/** What the import read from HubSpot. */
export interface Imported {
  connectionId: HubspotConnectionId;
  portalId: string;
  ticketId: string | null;
  threadId: string;
  title: string;
  guestName: string | null;
  handledBy: string | null;
  channel: ReturnType<typeof shadowChannel>;
  thread: ShadowThreadMessage[];
}

/** Reads the ticket's conversation through the workspace's HubSpot connection. Read only. */
/** How many cut emails one import fetches in full, and how many at once. */
const ORIGINAL_FETCHES = { max: 60, parallel: 5 } as const;

/**
 * D-320: HubSpot gives an email's newest reply only; the replay needs what the team read, so
 * cut messages are fetched in full (with their quoted history). A message whose original cannot
 * be read keeps the cut text.
 */
async function withOriginalText(
  token: string,
  threadId: string,
  messages: readonly HubspotMessage[],
  options: Parameters<typeof listThreadMessages>[2],
): Promise<HubspotMessage[]> {
  const out = [...messages];
  const cut = out
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => m.type === 'MESSAGE' && !m.archived && isTruncatedMessage(m))
    .slice(0, ORIGINAL_FETCHES.max);
  for (let k = 0; k < cut.length; k += ORIGINAL_FETCHES.parallel) {
    await Promise.all(
      cut.slice(k, k + ORIGINAL_FETCHES.parallel).map(async ({ m, i }) => {
        const text = await getOriginalMessageText(token, threadId, m.id, options);
        if (text) out[i] = { ...m, text, richText: null, truncationStatus: 'NOT_TRUNCATED' };
      }),
    );
  }
  return out;
}

export async function importThread(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  ticket: string,
  deps: ShadowHubspotDeps,
): Promise<Imported> {
  const ref = parseShadowTicketRef(ticket);
  if (!ref) throw new NotFound(SHADOW_COPY.ticketInvalid);
  const connections = await withTenant(tenant, (tx) =>
    tx
      .select({
        id: hubspotConnections.id,
        portalId: hubspotConnections.portalId,
        status: hubspotConnections.status,
      })
      .from(hubspotConnections)
      .where(eq(hubspotConnections.workspaceId, workspaceId))
      .orderBy(desc(hubspotConnections.createdAt)),
  );
  if (connections.length === 0) throw new Conflict(SHADOW_COPY.noConnection);
  const matching = ref.portalId
    ? connections.filter((c) => c.portalId === ref.portalId)
    : connections;
  if (matching.length === 0) throw new Conflict(SHADOW_COPY.noPortal);
  const connection = matching.find((c) => c.status === 'active');
  if (!connection) throw new Conflict(SHADOW_COPY.connectionPaused);

  const reader = await openReader(
    { orgId: tenant.orgId, workspaceId, connectionId: connection.id },
    deps,
  );
  if ('status' in reader) throw new Conflict(SHADOW_COPY.connectionPaused);
  const { token, options } = reader;
  try {
    let title: string | null = null;
    let threadId: string;
    if (ref.kind === 'ticket') {
      const found = await getHubspotTicket(token, ref.ticketId, options);
      if (!found) throw new NotFound(SHADOW_COPY.ticketMissing);
      title = found.subject;
      const [thread] = await listTicketThreads(token, ref.ticketId, options);
      if (!thread) throw new Conflict(SHADOW_COPY.noThread);
      threadId = thread.id;
    } else {
      const thread = await getHubspotThread(token, ref.threadId, options);
      if (!thread) throw new NotFound(SHADOW_COPY.ticketMissing);
      threadId = thread.id;
    }
    const listed = await listThreadMessages(token, threadId, options);
    const imported = shadowThreadFromHubspot(
      await withOriginalText(token, threadId, listed, options),
      title,
    );
    if (!imported.messages.some((m) => m.from === 'guest')) {
      throw new Conflict(SHADOW_COPY.noGuestMessages);
    }
    const kind = imported.channelId ? (reader.kinds.get(imported.channelId) ?? null) : null;
    return {
      connectionId: connection.id,
      portalId: connection.portalId,
      ticketId: ref.kind === 'ticket' ? ref.ticketId : null,
      threadId,
      title: withoutNul(title ?? `Conversation ${threadId}`).slice(0, SHADOW_LIMITS.titleChars),
      guestName: imported.guestName,
      handledBy: imported.handledBy,
      channel: shadowChannel(kind),
      thread: imported.messages,
    };
  } catch (error) {
    if (error instanceof HubspotAuthError) throw new Conflict(SHADOW_COPY.connectionPaused);
    if (error instanceof IntegrationHttpError) {
      if (error.code === 'not_found') throw new NotFound(SHADOW_COPY.ticketMissing);
      throw new Conflict(SHADOW_COPY.hubspotFailed);
    }
    throw error;
  }
}

/**
 * "Shadow a ticket" (D-320): reads the ticket's conversation from HubSpot and queues its replay
 * against the agent. Needs `agents:write`. Deleted agents and Jevs cannot be shadowed.
 */
export async function startShadowRun(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  input: StartShadowRunInput,
  deps: ShadowDeps & ShadowHubspotDeps,
): Promise<ShadowRunView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const parsed = parseInput(startShadowRunSchema, input, SHADOW_COPY.ticketInvalid);
  const agentId = parsed.agentId as AgentId;
  const { tenant } = actor;
  const now = deps.now?.() ?? new Date();
  return span('agent.shadow_start', { orgId: tenant.orgId, workspaceId }, async () => {
    // Fail fast on the agent before reading HubSpot.
    await withTenant(tenant, async (tx) => {
      await readLlmAgent(tx, workspaceId, agentId);
      await versionChoice(tx, workspaceId, agentId, parsed);
    });
    const imported = await importThread(tenant, workspaceId, parsed.ticket, deps);
    // D-180: start the producer before the transaction.
    if (!deps.queue) await startJobQueue();
    return withTenant(tenant, async (tx) => {
      await readLlmAgent(tx, workspaceId, agentId);
      const version = await versionChoice(tx, workspaceId, agentId, parsed);
      await assertNotRunning(tx, workspaceId, agentId, imported.threadId, now);
      const id = await queueRun(
        tx,
        tenant,
        workspaceId,
        {
          agentId,
          ...version,
          batchId: null,
          sourceRunId: null,
          ...imported,
        },
        deps.queue ?? jobQueue,
      );
      return loadView(tx, workspaceId, id);
    });
  });
}

/** "Run again" (D-320): the run's thread replayed again, optionally with another version. */
export async function rerunShadowRun(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  shadowRunId: string,
  input: RerunShadowInput = {},
  deps: ShadowDeps = {},
): Promise<ShadowRunView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertRunId(shadowRunId);
  const parsed = parseInput(rerunShadowSchema, input, SHADOW_COPY.versionMissing);
  const { tenant } = actor;
  const now = deps.now?.() ?? new Date();
  if (!deps.queue) await startJobQueue();
  return span('agent.shadow_rerun', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [source] = await tx
        .select()
        .from(shadowRuns)
        .where(and(eq(shadowRuns.id, shadowRunId), eq(shadowRuns.workspaceId, workspaceId)));
      if (!source) throw new NotFound(SHADOW_COPY.notFound);
      await readLlmAgent(tx, workspaceId, source.agentId);
      const version = await versionChoice(tx, workspaceId, source.agentId, parsed);
      await assertNotRunning(tx, workspaceId, source.agentId, source.threadId, now);
      const id = await queueRun(
        tx,
        tenant,
        workspaceId,
        {
          agentId: source.agentId,
          ...version,
          batchId: null,
          connectionId: source.connectionId,
          portalId: source.portalId,
          ticketId: source.ticketId,
          threadId: source.threadId,
          sourceRunId: source.id,
          title: source.title,
          guestName: source.guestName,
          handledBy: source.handledBy,
          channel: source.channel,
          thread: readShadowThread(source.thread),
        },
        deps.queue ?? jobQueue,
      );
      return loadView(tx, workspaceId, id);
    }),
  );
}

/** One run for the Shadow sheet. Needs `events:read` (it shows guest messages). */
export async function getShadowRun(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  shadowRunId: string,
): Promise<ShadowRunView> {
  assertRead(reader, workspaceId);
  assertRunId(shadowRunId);
  return span('agent.shadow_run_view', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, (tx) => loadView(tx, workspaceId, shadowRunId)),
  );
}

/**
 * "Change verdict" (D-320): a person's verdict for one reply, over the judge's. Needs
 * `agents:write`. Appends `agent.shadow_verdict_changed` (message number and verdicts only).
 */
export async function overrideShadowVerdict(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  shadowRunId: string,
  input: OverrideShadowVerdictInput,
  deps: Pick<ShadowDeps, 'now'> = {},
): Promise<ShadowRunView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertRunId(shadowRunId);
  const parsed = parseInput(overrideShadowVerdictSchema, input, SHADOW_COPY.notFound);
  const { tenant } = actor;
  const at = (deps.now?.() ?? new Date()).toISOString();
  return span('agent.shadow_verdict', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [row] = await tx
        .select()
        .from(shadowRuns)
        .where(and(eq(shadowRuns.id, shadowRunId), eq(shadowRuns.workspaceId, workspaceId)))
        .for('update');
      if (!row) throw new NotFound(SHADOW_COPY.notFound);
      const results = readShadowResults(row.results);
      const target = results.find((r) => r.index === parsed.index && r.status === 'done');
      if (!target) throw new NotFound(SHADOW_COPY.notFound);
      const before = shadowVerdict(target);
      const next = results.map((r) =>
        r === target
          ? {
              ...r,
              override: {
                verdict: parsed.verdict,
                by: tenant.userId ?? tenant.actor.id,
                byName: tenant.actor.label.slice(0, SHADOW_LIMITS.nameChars) || null,
                at,
              },
            }
          : r,
      );
      const tally = shadowTally(next);
      await tx
        .update(shadowRuns)
        .set({
          results: next,
          ...(row.status === 'completed' || row.status === 'failed'
            ? { same: tally.same, better: tally.better, worse: tally.worse, handoff: tally.handoff }
            : {}),
        })
        .where(eq(shadowRuns.id, row.id));
      const [agent] = await tx
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, row.agentId));
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.shadow_verdict_changed',
        actor: tenant.actor,
        subject: { kind: 'agent', id: row.agentId },
        summary: `${agent?.name ?? 'Agent'} shadow verdict changed for message ${parsed.index + 1}`,
        payload: {
          shadowRunId: row.id,
          message: parsed.index + 1,
          before,
          after: parsed.verdict,
        },
      });
      return loadView(tx, workspaceId, row.id);
    }),
  );
}
