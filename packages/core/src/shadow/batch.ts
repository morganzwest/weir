// Batch Shadow (D-323): many handled HubSpot tickets replayed against one agent version (live, a
// saved version or the draft), each as a normal shadow run, under one batch with one score.
//
// - "Shadow many tickets" (agents:write) picks the tickets (an inbox's closed conversations in a
//   date range, read from HubSpot now; or a pasted list), stores the batch and queues one
//   `agent.shadow_batch` job in the same transaction (D-103), with `agent.shadow_batch_started`
//   (IDs and counts only).
// - The job (processShadowBatch, run by apps/engine) imports the tickets one at a time and queues
//   their runs with the batch's version. A ticket already being replayed for the agent waits and is
//   tried again later (the one-active-run rule of D-320 holds); at the agent's daily budget the
//   rest are skipped. Each ticket's state is saved as it goes, so a retry continues.
// - "Run these tickets again" copies a batch's runs' threads into a new batch with another
//   version, without reading HubSpot again, so two versions can be compared on the same tickets.
// - Reading a batch needs `events:read`, as a run (it shows ticket subjects and why).
//
// Thread text and the judge's whys never reach the ledger, logs or spans.

import {
  type AgentId,
  agentDrafts,
  agentSpendToday,
  agents,
  type HubspotConnectionId,
  hubspotConnections,
  isId,
  type JobQueue,
  jobQueue,
  newId,
  type OrgId,
  type ShadowBatchId,
  type ShadowRunId,
  shadowBatches,
  shadowRuns,
  startJobQueue,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type HubspotInbox, listClosedInboxThreads, listHubspotInboxes } from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  Conflict,
  isWeirError,
  NotFound,
  parseShadowTicketList,
  QUEUE_NAMES,
  type RerunShadowBatchInput,
  readAgentSnapshot,
  readShadowBatchItems,
  readShadowThread,
  rerunShadowBatchSchema,
  SHADOW_BATCH_COPY,
  SHADOW_BATCH_LIMITS,
  SHADOW_COPY,
  type ShadowBatchItem,
  type ShadowBatchSource,
  type ShadowBatchStatus,
  type ShadowBatchSummary,
  type ShadowRunStatus,
  type ShadowTally,
  type StartShadowBatchInput,
  shadowBatchJobSchema,
  shadowBatchLedgerPayload,
  shadowBatchRange,
  shadowBatchSummary,
  startShadowBatchSchema,
  ValidationFailed,
} from '@weir/schemas';
import { type Logger, span } from '@weir/telemetry';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { type AgentActor, assertAgentAccess } from '../agents/access';
import { parseInput } from '../flows/access';
import { openReader } from '../integrations/hubspot-read';
import {
  assertNotRunning,
  assertRead,
  importThread,
  queueRun,
  readLlmAgent,
  type ShadowDeps,
  type ShadowHubspotDeps,
  toShadowRunView,
  versionChoice,
} from './shadow';

const BATCH_ACTOR = { kind: 'system', id: 'agent-shadow-batch', label: 'Shadow mode' } as const;

const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

function assertBatchId(id: string): asserts id is ShadowBatchId {
  if (!isId('shb', id)) throw new NotFound(SHADOW_BATCH_COPY.notFound);
}

const invalid = (path: string, message: string) =>
  new ValidationFailed(message, [{ path, message }]);

/** The workspace's active HubSpot connection (the newest), as Shadow mode reads tickets. */
async function activeConnection(tenant: TenantCtx, workspaceId: WorkspaceId) {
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
  const connection = connections.find((c) => c.status === 'active');
  if (!connection) throw new Conflict(SHADOW_COPY.connectionPaused);
  return connection;
}

async function readerOf(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: HubspotConnectionId,
  deps: ShadowHubspotDeps,
) {
  const reader = await openReader({ orgId: tenant.orgId, workspaceId, connectionId }, deps);
  if ('status' in reader) throw new Conflict(SHADOW_COPY.connectionPaused);
  return reader;
}

/** "Shadow many tickets": the HubSpot inboxes to choose from. Needs `agents:write`. */
export async function listShadowInboxes(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  deps: ShadowHubspotDeps,
): Promise<HubspotInbox[]> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const { tenant } = actor;
  return span('agent.shadow_inboxes', { orgId: tenant.orgId, workspaceId }, async () => {
    const connection = await activeConnection(tenant, workspaceId);
    const reader = await readerOf(tenant, workspaceId, connection.id, deps);
    try {
      return await listHubspotInboxes(reader.token, reader.options);
    } catch (error) {
      if (isWeirError(error)) throw error;
      throw new Conflict(SHADOW_COPY.hubspotFailed);
    }
  });
}

/** One ticket of the batch view. */
export interface ShadowBatchTicket {
  /** 0-based place in the batch. */
  position: number;
  /** The ticket ID or conversation the person gave; null for a copied ticket. */
  ref: string | null;
  state: ShadowBatchItem['state'];
  reason: string | null;
  run: {
    id: string;
    title: string;
    ticketId: string | null;
    status: ShadowRunStatus;
    total: number;
    tally: ShadowTally;
  } | null;
}

/** A batch in short, for "Compared with" and the recent list. */
export interface ShadowBatchRef {
  id: string;
  title: string;
  agentVersion: number | null;
  draft: boolean;
  createdAt: string;
}

export interface ShadowBatchView extends ShadowBatchRef {
  agentId: string;
  agentName: string;
  /** The agent's newest version now, and whether it has a draft (the version picker). */
  liveVersion: number | null;
  hasDraft: boolean;
  source: ShadowBatchSource;
  status: ShadowBatchStatus;
  reason: string | null;
  tickets: ShadowBatchTicket[];
  summary: ShadowBatchSummary;
  /** The batch this one copied, or the newest copy of this one: shown side by side. */
  compare: (ShadowBatchRef & { summary: ShadowBatchSummary }) | null;
}

type BatchRow = typeof shadowBatches.$inferSelect;

const refOf = (row: BatchRow): ShadowBatchRef => ({
  id: row.id,
  title: row.title,
  agentVersion: row.agentVersion,
  draft: row.draftSnapshot !== null,
  createdAt: row.createdAt,
});

/** The batch's runs (in ticket order) and its summary. */
async function summarise(tx: Tx, row: BatchRow) {
  const items = readShadowBatchItems(row.items);
  const runIds = items.flatMap((i) => (i.runId ? [i.runId as ShadowRunId] : []));
  const rows =
    runIds.length === 0
      ? []
      : await tx
          .select()
          .from(shadowRuns)
          .where(and(eq(shadowRuns.workspaceId, row.workspaceId), inArray(shadowRuns.id, runIds)));
  const agent = { name: '', version: null, hasDraft: false };
  const runs = new Map(rows.map((r) => [r.id as string, toShadowRunView(r, agent, null)]));
  const summary = shadowBatchSummary([...runs.values()], {
    total: row.total,
    skipped: items.filter((i) => i.state === 'skipped').length,
  });
  return { items, runs, summary };
}

async function loadBatchView(
  tx: Tx,
  workspaceId: WorkspaceId,
  batchId: ShadowBatchId,
): Promise<ShadowBatchView> {
  const [row] = await tx
    .select()
    .from(shadowBatches)
    .where(and(eq(shadowBatches.id, batchId), eq(shadowBatches.workspaceId, workspaceId)));
  if (!row) throw new NotFound(SHADOW_BATCH_COPY.notFound);
  const agent = await readLlmAgent(tx, workspaceId, row.agentId).catch(() => null);
  const [draftRow] = await tx
    .select({ agentId: agentDrafts.agentId })
    .from(agentDrafts)
    .where(eq(agentDrafts.agentId, row.agentId));
  const hasDraft = draftRow !== undefined;
  const { items, runs, summary } = await summarise(tx, row);
  const [other] = row.sourceBatchId
    ? await tx
        .select()
        .from(shadowBatches)
        .where(
          and(eq(shadowBatches.id, row.sourceBatchId), eq(shadowBatches.workspaceId, workspaceId)),
        )
    : await tx
        .select()
        .from(shadowBatches)
        .where(
          and(eq(shadowBatches.sourceBatchId, row.id), eq(shadowBatches.workspaceId, workspaceId)),
        )
        .orderBy(desc(shadowBatches.createdAt))
        .limit(1);
  const [agentName] = agent
    ? [agent.name]
    : (await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, row.agentId))).map(
        (a) => a.name,
      );
  return {
    ...refOf(row),
    agentId: row.agentId,
    agentName: agentName ?? 'Agent',
    liveVersion: agent?.version ?? null,
    hasDraft,
    source: row.source,
    status: row.status,
    reason: row.reason,
    tickets: items.map((item, position) => {
      const run = item.runId ? runs.get(item.runId) : undefined;
      return {
        position,
        ref: item.ref,
        state: item.state,
        reason: item.reason,
        run: run
          ? {
              id: run.id,
              title: run.title,
              ticketId: run.ticketId,
              status: run.status,
              total: run.total,
              tally: run.tally,
            }
          : null,
      };
    }),
    summary,
    compare: other ? { ...refOf(other), summary: (await summarise(tx, other)).summary } : null,
  };
}

/** A batch row with its job and ledger entry, in the caller's transaction (D-103). */
async function queueBatch(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  agent: { id: AgentId; name: string },
  batch: {
    agentVersion: number | null;
    draftSnapshot: Record<string, unknown> | null;
    source: ShadowBatchSource;
    sourceBatchId: ShadowBatchId | null;
    connectionId: HubspotConnectionId | null;
    inboxId: string | null;
    closedFrom: string | null;
    closedTo: string | null;
    title: string;
    items: ShadowBatchItem[];
  },
  queue: JobQueue,
): Promise<ShadowBatchId> {
  const id = newId('shb');
  await tx.insert(shadowBatches).values({
    id,
    orgId: tenant.orgId,
    workspaceId,
    agentId: agent.id,
    ...batch,
    title: batch.title.slice(0, 300),
    total: batch.items.length,
    requestedBy: userOf(tenant),
  });
  await queue.send(
    tx,
    QUEUE_NAMES.agentShadowBatch,
    { orgId: tenant.orgId, workspaceId, batchId: id },
    { singletonKey: id },
  );
  await append(tx, tenant, {
    workspaceId,
    type: 'agent.shadow_batch_started',
    actor: tenant.actor,
    subject: { kind: 'agent', id: agent.id },
    summary: `${agent.name} shadow batch started: ${batch.items.length} ${
      batch.items.length === 1 ? 'ticket' : 'tickets'
    }`,
    payload: shadowBatchLedgerPayload({
      batchId: id,
      agentVersion: batch.agentVersion,
      draft: batch.draftSnapshot !== null,
      source: batch.source,
      tickets: batch.items.length,
      connectionId: batch.connectionId,
      inboxId: batch.inboxId,
      sourceBatchId: batch.sourceBatchId,
    }),
  });
  return id;
}

const pending = (patch: Partial<ShadowBatchItem>): ShadowBatchItem => ({
  ref: null,
  sourceRunId: null,
  state: 'pending',
  runId: null,
  reason: null,
  waits: 0,
  ...patch,
});

const DAY_LABEL = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

/**
 * "Shadow many tickets" (D-323): picks the tickets and queues the batch. Needs `agents:write`.
 * Jevs cannot be shadowed; the draft must exist when chosen.
 */
export async function startShadowBatch(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  input: StartShadowBatchInput,
  deps: ShadowDeps & ShadowHubspotDeps,
): Promise<ShadowBatchView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const parsed = parseInput(startShadowBatchSchema, input, SHADOW_BATCH_COPY.listEmpty);
  const agentId = parsed.agentId as AgentId;
  const { tenant } = actor;
  return span('agent.shadow_batch_start', { orgId: tenant.orgId, workspaceId }, async () => {
    // Fail fast on the agent and version before reading HubSpot.
    await withTenant(tenant, async (tx) => {
      await readLlmAgent(tx, workspaceId, agentId);
      await versionChoice(tx, workspaceId, agentId, parsed);
    });
    let picked: {
      refs: string[];
      title: string;
      connectionId: HubspotConnectionId | null;
      inboxId: string | null;
      closedFrom: string | null;
      closedTo: string | null;
    };
    if (parsed.source === 'tickets') {
      const { refs, invalid: bad } = parseShadowTicketList(parsed.tickets);
      if (bad > 0) throw invalid('tickets', SHADOW_BATCH_COPY.listInvalid(bad));
      if (refs.length === 0) throw invalid('tickets', SHADOW_BATCH_COPY.listEmpty);
      if (refs.length > SHADOW_BATCH_LIMITS.tickets) {
        throw invalid('tickets', SHADOW_BATCH_COPY.listTooMany);
      }
      picked = {
        refs,
        title: `${refs.length} ${refs.length === 1 ? 'ticket' : 'tickets'}`,
        connectionId: null,
        inboxId: null,
        closedFrom: null,
        closedTo: null,
      };
    } else {
      const range = shadowBatchRange(parsed.closedFrom, parsed.closedTo);
      if ('error' in range) throw invalid('closedFrom', range.error);
      const connection = await activeConnection(tenant, workspaceId);
      const reader = await readerOf(tenant, workspaceId, connection.id, deps);
      let threads: Awaited<ReturnType<typeof listClosedInboxThreads>>;
      try {
        threads = await listClosedInboxThreads(
          reader.token,
          { inboxId: parsed.inboxId, from: range.from, to: range.to, limit: parsed.count },
          reader.options,
        );
      } catch (error) {
        if (isWeirError(error)) throw error;
        throw new Conflict(SHADOW_COPY.hubspotFailed);
      }
      if (threads.length === 0) throw new Conflict(SHADOW_BATCH_COPY.noTickets);
      picked = {
        refs: threads.map((t) => `hubspot-${connection.portalId}-${t.id}`),
        title: `${parsed.inboxName}, ${DAY_LABEL.format(range.from)} to ${DAY_LABEL.format(range.to)}`,
        connectionId: connection.id,
        inboxId: parsed.inboxId,
        closedFrom: range.from.toISOString(),
        closedTo: range.to.toISOString(),
      };
    }
    // D-180: start the producer before the transaction.
    if (!deps.queue) await startJobQueue();
    return withTenant(tenant, async (tx) => {
      const agent = await readLlmAgent(tx, workspaceId, agentId);
      const version = await versionChoice(tx, workspaceId, agentId, parsed);
      const id = await queueBatch(
        tx,
        tenant,
        workspaceId,
        agent,
        {
          // The live version now, so every run replays the same configuration.
          agentVersion: version.agentVersion ?? agent.version,
          draftSnapshot: version.draftSnapshot as unknown as Record<string, unknown> | null,
          source: parsed.source,
          sourceBatchId: null,
          connectionId: picked.connectionId,
          inboxId: picked.inboxId,
          closedFrom: picked.closedFrom,
          closedTo: picked.closedTo,
          title: picked.title,
          items: picked.refs.map((ref) => pending({ ref })),
        },
        deps.queue ?? jobQueue,
      );
      return loadBatchView(tx, workspaceId, id);
    });
  });
}

/**
 * "Run these tickets again" (D-323): the same tickets (the threads its runs imported) replayed
 * with another version, as a new batch compared with this one. Needs `agents:write`.
 */
export async function rerunShadowBatch(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  batchId: string,
  input: RerunShadowBatchInput,
  deps: ShadowDeps = {},
): Promise<ShadowBatchView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertBatchId(batchId);
  const parsed = parseInput(rerunShadowBatchSchema, input, SHADOW_COPY.versionMissing);
  const { tenant } = actor;
  if (!deps.queue) await startJobQueue();
  return span('agent.shadow_batch_rerun', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [source] = await tx
        .select()
        .from(shadowBatches)
        .where(and(eq(shadowBatches.id, batchId), eq(shadowBatches.workspaceId, workspaceId)));
      if (!source) throw new NotFound(SHADOW_BATCH_COPY.notFound);
      const agent = await readLlmAgent(tx, workspaceId, source.agentId);
      const version = await versionChoice(tx, workspaceId, source.agentId, parsed);
      const items = readShadowBatchItems(source.items).flatMap((i) =>
        i.runId ? [pending({ sourceRunId: i.runId })] : [],
      );
      if (items.length === 0) throw new Conflict(SHADOW_BATCH_COPY.noReplies);
      const id = await queueBatch(
        tx,
        tenant,
        workspaceId,
        agent,
        {
          agentVersion: version.agentVersion ?? agent.version,
          draftSnapshot: version.draftSnapshot as unknown as Record<string, unknown> | null,
          source: 'batch',
          sourceBatchId: source.id,
          connectionId: source.connectionId,
          inboxId: source.inboxId,
          closedFrom: source.closedFrom,
          closedTo: source.closedTo,
          title: source.title,
          items,
        },
        deps.queue ?? jobQueue,
      );
      return loadBatchView(tx, workspaceId, id);
    }),
  );
}

/** One batch for its summary page. Needs `events:read` (it shows ticket subjects and whys). */
export async function getShadowBatch(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  batchId: string,
): Promise<ShadowBatchView> {
  assertRead(reader, workspaceId);
  assertBatchId(batchId);
  return span('agent.shadow_batch_view', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, (tx) => loadBatchView(tx, workspaceId, batchId)),
  );
}

/** The agent's newest batches (at most 10), for the start dialog. Needs `events:read`. */
export async function listShadowBatches(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<ShadowBatchRef[]> {
  assertRead(reader, workspaceId);
  if (!isId('ag', agentId)) throw new NotFound(SHADOW_BATCH_COPY.notFound);
  return span('agent.shadow_batches', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      // Another workspace's (or organisation's) agent is not found, never an empty list (T8.2).
      const [agent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId as AgentId),
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
          ),
        );
      if (!agent) throw new NotFound(SHADOW_BATCH_COPY.notFound);
      return (
        await tx
          .select()
          .from(shadowBatches)
          .where(
            and(
              eq(shadowBatches.workspaceId, workspaceId),
              eq(shadowBatches.agentId, agentId as AgentId),
            ),
          )
          .orderBy(desc(shadowBatches.createdAt))
          .limit(10)
      ).map(refOf);
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// The job

export interface ShadowBatchJobDeps extends ShadowDeps, ShadowHubspotDeps {
  /** pg-boss will not retry this job again: skip what still fails instead of throwing. */
  lastAttempt?: boolean;
  logger?: Logger;
}

export type ShadowBatchOutcome =
  | { kind: 'invalid' }
  | { kind: 'missing' }
  | { kind: 'failed'; reason: string }
  | { kind: 'done'; queued: number; skipped: number; waiting: number };

/** Saves the items (and the status) as they are now. */
async function saveItems(
  ctx: TenantCtx,
  batchId: ShadowBatchId,
  items: ShadowBatchItem[],
  status?: ShadowBatchStatus,
  reason?: string,
): Promise<void> {
  await withTenant(ctx, (tx) =>
    tx
      .update(shadowBatches)
      .set({ items, ...(status ? { status } : {}), ...(reason ? { reason } : {}) })
      .where(eq(shadowBatches.id, batchId)),
  );
}

/**
 * Runs (or continues) one `agent.shadow_batch` job (D-323). Throws only when retrying the job can
 * help (HubSpot or the database failed before the last attempt); progress is saved per ticket.
 */
export async function processShadowBatch(
  data: unknown,
  deps: ShadowBatchJobDeps,
): Promise<ShadowBatchOutcome> {
  const parsed = shadowBatchJobSchema.safeParse(data);
  if (!parsed.success) return { kind: 'invalid' };
  const orgId = parsed.data.orgId as OrgId;
  const workspaceId = parsed.data.workspaceId as WorkspaceId;
  const batchId = parsed.data.batchId as ShadowBatchId;
  const ctx: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: BATCH_ACTOR };
  const now = () => deps.now?.() ?? new Date();
  return span(
    'agent.shadow_batch',
    { orgId, workspaceId, 'weir.shadow_batch.id': batchId },
    async () => {
      const claimed = await withTenant(ctx, async (tx) => {
        const [row] = await tx
          .select()
          .from(shadowBatches)
          .where(and(eq(shadowBatches.id, batchId), eq(shadowBatches.workspaceId, workspaceId)))
          .for('update');
        if (!row) return null;
        await tx
          .update(shadowBatches)
          .set({ status: 'importing', attempts: row.attempts + 1 })
          .where(eq(shadowBatches.id, batchId));
        return row;
      });
      if (!claimed) return { kind: 'missing' };
      const items = readShadowBatchItems(claimed.items);
      const agentId = claimed.agentId;
      const draft = claimed.draftSnapshot ? readAgentSnapshot(claimed.draftSnapshot) : null;
      try {
        await withTenant(ctx, (tx) => readLlmAgent(tx, workspaceId, agentId));
        if (claimed.draftSnapshot && draft?.kind !== 'llm') {
          throw new NotFound(SHADOW_COPY.draftMissing);
        }
      } catch (error) {
        if (!isWeirError(error)) throw error;
        const reason = error.code === 'not_found' ? SHADOW_COPY.agentDeleted : error.detail;
        const rest = items.map((i) =>
          i.state === 'pending' ? { ...i, state: 'skipped' as const, reason } : i,
        );
        await saveItems(ctx, batchId, rest, 'failed', reason);
        return { kind: 'failed', reason };
      }
      const [budgetRow] = await withTenant(ctx, (tx) =>
        tx
          .select({ dailyBudgetPence: agents.dailyBudgetPence })
          .from(agents)
          .where(eq(agents.id, agentId)),
      );
      const budgetMicroPence = (budgetRow?.dailyBudgetPence ?? 0) * 1_000_000;
      const queue = deps.queue ?? jobQueue;
      if (!deps.queue) await startJobQueue();

      for (const [index, item] of items.entries()) {
        if (item.state !== 'pending') continue;
        const skip = (reason: string) => {
          items[index] = { ...item, state: 'skipped', reason };
        };
        // D-288: replays spend the agent's budget; at the budget the rest are skipped.
        const spent = await withTenant(ctx, async (tx) => {
          const spend = await agentSpendToday(tx, {
            orgId,
            workspaceId,
            agentIds: [agentId],
            now: now(),
          });
          return spend.get(agentId)?.spentMicroPence ?? 0;
        });
        if (spent >= budgetMicroPence) {
          skip(SHADOW_BATCH_COPY.budget);
          await saveItems(ctx, batchId, items);
          continue;
        }
        // The ticket's thread: read from HubSpot, or copied from the run it replays again.
        let thread: Awaited<ReturnType<typeof importThread>> | null = null;
        try {
          if (item.ref) {
            thread = await importThread(ctx, workspaceId, item.ref, deps);
          } else if (item.sourceRunId) {
            const [source] = await withTenant(ctx, (tx) =>
              tx
                .select()
                .from(shadowRuns)
                .where(
                  and(
                    eq(shadowRuns.id, item.sourceRunId as ShadowRunId),
                    eq(shadowRuns.workspaceId, workspaceId),
                  ),
                ),
            );
            if (!source) throw new NotFound(SHADOW_BATCH_COPY.sourceMissing);
            thread = {
              connectionId: source.connectionId as HubspotConnectionId,
              portalId: source.portalId ?? '',
              ticketId: source.ticketId,
              threadId: source.threadId,
              title: source.title,
              guestName: source.guestName,
              handledBy: source.handledBy,
              channel: source.channel,
              thread: readShadowThread(source.thread),
            };
          }
        } catch (error) {
          if (!isWeirError(error)) {
            if (!deps.lastAttempt) throw error;
            skip(SHADOW_COPY.hubspotFailed);
            await saveItems(ctx, batchId, items);
            continue;
          }
          // HubSpot could not answer just now: the job's retry tries again.
          if (error.detail === SHADOW_COPY.hubspotFailed && !deps.lastAttempt) throw error;
          skip(error.detail);
          await saveItems(ctx, batchId, items);
          continue;
        }
        if (!thread) {
          skip(SHADOW_COPY.ticketInvalid);
          await saveItems(ctx, batchId, items);
          continue;
        }
        const imported = thread;
        const queued = await withTenant(ctx, async (tx) => {
          try {
            await assertNotRunning(tx, workspaceId, agentId, imported.threadId, now());
          } catch (error) {
            if (error instanceof Conflict) return null;
            throw error;
          }
          return queueRun(
            tx,
            ctx,
            workspaceId,
            {
              agentId,
              agentVersion: claimed.agentVersion,
              draftSnapshot: draft?.kind === 'llm' ? draft : null,
              batchId,
              connectionId: imported.connectionId,
              portalId: imported.portalId || null,
              ticketId: imported.ticketId,
              threadId: imported.threadId,
              sourceRunId: item.sourceRunId as ShadowRunId | null,
              title: imported.title,
              guestName: imported.guestName,
              handledBy: imported.handledBy,
              channel: imported.channel,
              thread: imported.thread,
            },
            queue,
          ).catch((error: unknown) => {
            // The run's job could not be queued because one is already queued for it.
            if (error instanceof Conflict) return null;
            throw error;
          });
        });
        if (queued) {
          items[index] = { ...item, state: 'queued', runId: queued };
        } else if (item.waits + 1 >= SHADOW_BATCH_LIMITS.retries) {
          skip(SHADOW_BATCH_COPY.busy);
        } else {
          items[index] = { ...item, waits: item.waits + 1 };
        }
        await saveItems(ctx, batchId, items);
      }

      const waiting = items.filter((i) => i.state === 'pending').length;
      if (waiting > 0) {
        // Busy tickets: look again in a few minutes.
        await withTenant(ctx, async (tx) => {
          await tx
            .update(shadowBatches)
            .set({ items, status: 'importing' })
            .where(eq(shadowBatches.id, batchId));
          await queue.send(
            tx,
            QUEUE_NAMES.agentShadowBatch,
            { orgId, workspaceId, batchId },
            { startAfter: new Date(now().getTime() + SHADOW_BATCH_LIMITS.retryMinutes * 60_000) },
          );
        });
      } else {
        await saveItems(ctx, batchId, items, 'started');
      }
      const result = {
        queued: items.filter((i) => i.state === 'queued').length,
        skipped: items.filter((i) => i.state === 'skipped').length,
        waiting,
      };
      deps.logger?.info({ shadowBatchId: batchId, agentId, ...result }, 'shadow batch imported');
      return { kind: 'done', ...result };
    },
  );
}
