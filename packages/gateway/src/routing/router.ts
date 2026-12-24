// The gateway router (SPEC FR-23, §7.2 step 3, BUILD_PLAN §3.3 and T2.3, D-13, D-14, D-15, D-101,
// D-103). Runs inside the publish transaction for every accepted event: finds the active flows the
// event triggers, applies each trigger's filter and the flow's idempotency expression, inserts the
// runs `queued` (pinned version and definition snapshot) and sends one `run.start` job per run on
// the same connection, so the event, its ledger entry, its runs and their jobs commit together or
// not at all (risk R7).
//
// The router writes no ledger entry: `run.started` belongs to the engine when the run leaves the
// queue (T2.4, FR-76), and `agent.turn` to the turn worker when the turn settles (T3.8).
//
// Agent turns (FR-23, FR-43, D-123): every active agent of the workspace subscribed to the event's
// name gets one `queued` turn row and one `agent.turn` job, in the same transaction. Test events
// start no turns (D-40), and an agent never answers its own contract calls.
// D-355: an agent limited to some inboxes skips events from other inboxes (`meta.inboxKey`), and
// agents that take turns share a conversation: only one of them gets the turn (./claims.ts).
//
// Waiting runs (FR-23, FR-73, T4.3, D-134): runs parked at a wait step for this event name whose
// match key equals the key this event offers are resumed in the same transaction: the received
// event goes onto `wait_for.resolution` (D-132), the run goes back to `running`, its
// `wait.timeout` job is deleted and a `run.advance` is scheduled. A waiting run whose row another
// transaction holds is not waited for (that could deadlock against the ledger lock this
// transaction already holds); it only gets the `run.advance`, and the advancer finds the event
// itself. Publishes are serialised per workspace (D-77) and a wait parks under the same lock, so
// an event can never slip between a wait's early check and its parking.
//
// Calls (D-244): an event a flow publishes with `meta.call` starts only the flow it names, as a
// child run (./call.ts).
// Hand-offs (D-275, D-276): an accepted `conversation.handoff` event hands its conversation to
// people in the same transaction (raiseHandoff), and a conversation with an open hand-off starts
// no agent turns until a person gives it back. Flows still run for its events.

import {
  type AgentTurnId,
  type ContractId,
  type CorrelationId,
  type EventId,
  type FlowId,
  type JobQueue,
  jobQueue,
  type Notifier,
  newId,
  type RunId,
  type StepId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  type AgentTurnJob,
  answersInbox,
  conversationIdOf,
  type FlowDefinition,
  flowDefinitionSchema,
  HANDOFF_CONTRACT_NAME,
  inboundMessageOf,
  matchesTriggerFilter,
  type ParkedStepResolution,
  QUEUE_NAMES,
  triggerNodeOf,
  WAIT_COPY,
  type WaitingForEvent,
  type WeirEvent,
  waitingForEventSchema,
  waitKeyFor,
  waitStepOutput,
} from '@weir/schemas';
import { getMeter, span } from '@weir/telemetry';
import { and, asc, desc, eq, gt, isNull, notInArray, or, type SQL, sql } from 'drizzle-orm';
import { openHandoffOf, raiseHandoff } from '../handoffs';
import { getPolicy } from '../store';
import type { RouteResult, Router } from '../types';
import { routeCall } from './call';
import { takeTurns } from './claims';
import { runIdempotencyKey, type TriggerRow, triggerMatches } from './match';

const {
  agents,
  agentSubscriptions,
  agentTurns,
  flows,
  flowTriggers,
  flowVersions,
  runs,
  routeSkips,
} = schema;

/** Collaborators of the router. */
export interface FlowRouterDeps {
  /**
   * Sends `run.start` and `agent.turn`. Defaults to the process's pg-boss producer (@weir/db
   * `jobQueue`).
   */
  queue?: JobQueue;
  /**
   * A flow that must not start a run for this event: a draft test run's own flow, whose live
   * version must not also run (FR-67, D-32, T5.5).
   */
  excludeFlowId?: FlowId;
  /** The bell and Teams for hand-offs (D-276). Defaults to @weir/db's notifier. */
  notifier?: Notifier;
}

/**
 * Queues one turn per active agent subscribed to the event (FR-23, FR-43, D-123). The turn row and
 * its job commit with the event; the unique (agent, event) key makes a repeated route a no-op.
 */
async function queueAgentTurns(
  tx: Tx,
  tenant: TenantCtx,
  event: WeirEvent,
  queue: JobQueue,
): Promise<AgentTurnId[]> {
  // D-40: test traffic starts test runs only, never a conversation turn.
  if (event.test) return [];
  const workspaceId = event.workspaceId as WorkspaceId;
  const candidates = await tx
    .select({
      id: agents.id,
      inboxKeys: agents.inboxKeys,
      takesTurns: agents.takesTurns,
      turnPriority: agents.turnPriority,
    })
    .from(agentSubscriptions)
    .innerJoin(
      agents,
      and(eq(agents.id, agentSubscriptions.agentId), eq(agents.workspaceId, workspaceId)),
    )
    .where(
      and(
        eq(agentSubscriptions.workspaceId, workspaceId),
        eq(agentSubscriptions.eventName, event.name),
        eq(agents.status, 'active'),
        isNull(agents.deletedAt),
      ),
    )
    .orderBy(asc(agents.id));
  const ownCall = event.source.kind === 'agent' ? event.source.id : undefined;
  const conversationId = conversationIdOf(event);
  // D-355: agents limited to other inboxes do not hear this one; an agent never answers itself.
  const eligible = candidates.filter(
    (agent) => agent.id !== ownCall && answersInbox(agent.inboxKeys, event.meta.inboxKey),
  );
  // D-276: people have this conversation; agents stay quiet until it is given back.
  if (eligible.length > 0 && conversationId) {
    if (await openHandoffOf(tx, workspaceId, conversationId)) return [];
  }
  const subscribed = await takeTurns(tx, {
    orgId: tenant.orgId,
    workspaceId,
    conversationId,
    at: event.ts,
    agents: eligible,
  });
  const message = inboundMessageOf(event.data);
  const turnIds: AgentTurnId[] = [];
  for (const agent of subscribed) {
    const turnId = newId('turn');
    const [inserted] = await tx
      .insert(agentTurns)
      .values({
        id: turnId,
        orgId: tenant.orgId,
        workspaceId,
        agentId: agent.id,
        eventId: event.id as EventId,
        correlationId: event.correlationId as CorrelationId,
        conversationId,
        message,
        // The gateway's clock, so activity and spend follow the event time.
        createdAt: event.ts,
        updatedAt: event.ts,
      })
      .onConflictDoNothing({ target: [agentTurns.agentId, agentTurns.eventId] })
      .returning({ id: agentTurns.id });
    if (!inserted) continue;
    const job: AgentTurnJob = { turnId, agentId: agent.id, eventId: event.id };
    await queue.send(tx, QUEUE_NAMES.agentTurn, { ...job }, { singletonKey: turnId });
    turnIds.push(turnId);
  }
  return turnIds;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * D-275: the consumer of `conversation.handoff`. Hands the event's conversation (its
 * `meta.conversationId`, else `data.conversationId`) to people. An agent's call came from a turn
 * whose reply is the guest's line, so no second line is sent (D-276). Test events raise nothing.
 */
async function handOff(
  tx: Tx,
  tenant: TenantCtx,
  event: WeirEvent,
  deps: { queue: JobQueue; notifier?: Notifier | undefined },
) {
  const { source } = event;
  await raiseHandoff(
    tx,
    tenant,
    {
      workspaceId: event.workspaceId as WorkspaceId,
      trigger: 'contract',
      actor: { kind: source.kind, id: source.id ?? source.kind, label: source.label },
      reason: text(event.data.reason),
      summary: text(event.data.summary),
      conversationId: conversationIdOf(event),
      correlationId: event.correlationId,
      eventId: event.id,
      runId: event.meta.fromRun ?? null,
      agentId: source.kind === 'agent' ? (source.id ?? null) : null,
      sourceKey: `evt:${event.id}`,
      guestTold: event.meta.viaTurn !== undefined,
      test: event.test,
      now: new Date(event.ts),
    },
    { queue: deps.queue, ...(deps.notifier ? { notifier: deps.notifier } : {}) },
  );
}

/** The wait this run is parked at, if `waitFor` is a valid wait-for-event (D-134). */
function waitOf(waitFor: Record<string, unknown> | null): WaitingForEvent | null {
  const parsed = waitingForEventSchema.safeParse(waitFor);
  return parsed.success ? parsed.data : null;
}

/**
 * Resumes the runs waiting for `event` (FR-23, FR-73, D-134). Matches on the event name, the test
 * flag (D-40) and the match key; a run never resumes on an event it emitted itself, nor after its
 * wait timed out. Returns the resumed runs in the order they started waiting.
 */
async function resumeWaitingRuns(tx: Tx, event: WeirEvent, queue: JobQueue): Promise<RunId[]> {
  const waitEvent = sql`(${runs.waitFor}->>'event')`;
  const waitMatch = sql`(${runs.waitFor}->>'match')`;
  const waitKey = sql`(${runs.waitFor}->>'key')`;
  const waiting = and(
    eq(runs.workspaceId, event.workspaceId as WorkspaceId),
    eq(runs.status, 'waiting'),
    sql`${waitEvent} = ${event.name}`,
  );
  // The distinct matches in use (a handful per event name), then the key this event offers each.
  const matches = await tx
    .selectDistinct({ match: sql<string | null>`${waitMatch}` })
    .from(runs)
    .where(waiting);
  const keyed: SQL[] = [];
  for (const { match } of matches) {
    const key = match === null ? null : waitKeyFor(match, event);
    if (match !== null && key !== null) {
      keyed.push(sql`(${waitMatch} = ${match} and ${waitKey} = ${key})`);
    }
  }
  if (keyed.length === 0) return [];
  const where = and(waiting, eq(runs.test, event.test), or(...keyed));
  const columns = { id: runs.id, waitFor: runs.waitFor };
  const order = [asc(runs.createdAt), asc(runs.id)];
  const matched = await tx
    .select(columns)
    .from(runs)
    .where(where)
    .orderBy(...order);
  if (matched.length === 0) return [];
  const locked = new Map(
    (
      await tx
        .select(columns)
        .from(runs)
        .where(where)
        .orderBy(...order)
        .for('update', { skipLocked: true })
    ).map((row) => [row.id, row]),
  );

  const fromRun = event.meta?.fromRun;
  const at = Date.parse(event.ts);
  const resumed: RunId[] = [];
  for (const row of matched) {
    const wait = waitOf(locked.get(row.id)?.waitFor ?? row.waitFor);
    if (!wait || row.id === fromRun || at > Date.parse(wait.until)) continue;
    const lockedRow = locked.get(row.id);
    if (lockedRow) {
      const resolution: ParkedStepResolution = {
        stepId: wait.stepId,
        port: 'out',
        output: waitStepOutput(event),
        logs: [{ level: 'info', msg: WAIT_COPY.log.received(event.name, event.id) }],
      };
      await tx
        .update(runs)
        .set({ status: 'running', waitFor: { ...lockedRow.waitFor, resolution } })
        .where(eq(runs.id, row.id));
      await queue.cancelQueued(tx, QUEUE_NAMES.waitTimeout, wait.stepId as StepId);
    }
    await queue.schedule(tx, QUEUE_NAMES.runAdvance, { runId: row.id }, { singletonKey: row.id });
    resumed.push(row.id);
  }
  return resumed;
}

/** Why a matched flow started no run, for the span and the metric. */
type SkipReason = 'filter' | 'duplicate' | 'invalid_definition';

/** Run statuses that do not count as an earlier run of the same request (D-15). */
const NOT_DUPLICATES = ['failed', 'cancelled'] as const;

// Published versions are immutable (D-101), so a parsed definition can be reused for as long as the
// process lives. Bounded so a large tenant base cannot grow it without limit.
const DEFINITION_CACHE_MAX = 500;
const definitionCache = new Map<string, FlowDefinition>();

function parsedDefinition(flowId: FlowId, version: number, raw: unknown): FlowDefinition | null {
  const key = `${flowId}:${version}`;
  const cached = definitionCache.get(key);
  if (cached) {
    // Refresh recency (Map keeps insertion order).
    definitionCache.delete(key);
    definitionCache.set(key, cached);
    return cached;
  }
  const parsed = flowDefinitionSchema.safeParse(raw);
  if (!parsed.success) return null;
  definitionCache.set(key, parsed.data);
  if (definitionCache.size > DEFINITION_CACHE_MAX) {
    const oldest = definitionCache.keys().next().value;
    if (oldest !== undefined) definitionCache.delete(oldest);
  }
  return parsed.data;
}

interface Candidate extends TriggerRow {
  version: number;
  definition: unknown;
}

/**
 * Active, non-deleted flows whose trigger may fire for `event` (D-12, D-101), in flow creation
 * order. The trigger kind rules are applied afterwards by {@link triggerMatches}.
 */
async function candidates(tx: Tx, event: WeirEvent): Promise<Candidate[]> {
  const byName = eq(flowTriggers.name, event.name);
  const byContract = event.contractId
    ? and(
        eq(flowTriggers.kind, 'contract'),
        eq(flowTriggers.contractId, event.contractId as ContractId),
      )
    : undefined;
  const rows = await tx
    .select({
      flowId: flowTriggers.flowId,
      kind: flowTriggers.kind,
      name: flowTriggers.name,
      contractId: flowTriggers.contractId,
      version: flowVersions.version,
      definition: flowVersions.definition,
    })
    .from(flowTriggers)
    .innerJoin(flows, eq(flows.id, flowTriggers.flowId))
    .innerJoin(
      flowVersions,
      and(eq(flowVersions.flowId, flows.id), eq(flowVersions.version, flows.currentVersion)),
    )
    .where(
      and(
        eq(flowTriggers.workspaceId, event.workspaceId as WorkspaceId),
        eq(flows.status, 'active'),
        isNull(flows.deletedAt),
        byContract ? or(byName, byContract) : byName,
      ),
    )
    .orderBy(asc(flowTriggers.flowId));
  return rows;
}

/** The newest earlier run of the same flow and key inside the window (D-15), if any. */
async function duplicateOf(
  tx: Tx,
  event: WeirEvent,
  flowId: FlowId,
  key: string,
  windowMinutes: number,
): Promise<RunId | null> {
  const since = new Date(Date.parse(event.ts) - windowMinutes * 60_000).toISOString();
  const [row] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, event.workspaceId as WorkspaceId),
        eq(runs.flowId, flowId),
        eq(runs.idempotencyKey, key),
        gt(runs.createdAt, since),
        eq(runs.test, false),
        notInArray(runs.status, [...NOT_DUPLICATES]),
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Creates the router (FR-23): runs of matching flows, turns of subscribed agents (T3.8) and
 * waiting runs resumed by the event (T4.3).
 */
export function createFlowRouter(deps: FlowRouterDeps = {}): Router {
  const queue = deps.queue ?? jobQueue;
  return {
    async route(tx: Tx, tenant: TenantCtx, event: WeirEvent): Promise<RouteResult> {
      const result: RouteResult = { runIds: [], turnIds: [], resumedRunIds: [] };
      if (event.status !== 'accepted') return result;
      const workspaceId = event.workspaceId as WorkspaceId;
      const eventId = event.id as EventId;
      return span(
        'gateway.route',
        {
          orgId: tenant.orgId,
          workspaceId: event.workspaceId,
          'weir.event_id': event.id,
          'weir.correlation_id': event.correlationId,
        },
        async (s) => {
          // D-244: a Run flow or For each call starts the flow it names and nothing else.
          const call = event.source.kind === 'flow' ? event.meta.call : undefined;
          if (call) {
            result.call = await routeCall({
              tx,
              tenant,
              event,
              call,
              queue,
              definitionOf: parsedDefinition,
            });
            if (result.call.status === 'started') result.runIds.push(result.call.runId);
            s.setAttributes({
              'weir.route.call': result.call.status,
              ...(result.call.status === 'refused' ? { 'weir.reason': result.call.reason } : {}),
            });
            return result;
          }

          const skipped = getMeter('@weir/gateway').createCounter('weir_route_skipped_total');
          const skip = (flowId: FlowId, reason: SkipReason) => {
            s.addEvent('flow skipped', { 'weir.flow_id': flowId, 'weir.reason': reason });
            skipped.add(1, { reason });
          };

          const matched = (await candidates(tx, event)).filter(
            (c) => c.flowId !== deps.excludeFlowId && triggerMatches(c, event),
          );
          let windowMinutes: number | undefined;
          for (const candidate of matched) {
            const definition = parsedDefinition(
              candidate.flowId,
              candidate.version,
              candidate.definition,
            );
            const triggerNode = definition ? triggerNodeOf(definition) : undefined;
            if (!definition || !triggerNode) {
              // Published definitions were validated (FR-66); a row that no longer parses must not
              // block the event or the other flows.
              skip(candidate.flowId, 'invalid_definition');
              continue;
            }
            let passes: boolean;
            try {
              passes = matchesTriggerFilter(definition.trigger.filter, event);
            } catch {
              skip(candidate.flowId, 'invalid_definition');
              continue;
            }
            if (!passes) {
              // D-14: a non-matching event starts no run and writes nothing.
              skip(candidate.flowId, 'filter');
              continue;
            }

            const runId = newId('run');
            const key = runIdempotencyKey(definition.settings, event, {
              id: runId,
              flowId: candidate.flowId,
              flowVersion: candidate.version,
              correlationId: event.correlationId,
              hop: event.hop,
              test: event.test,
              startedAt: null,
            });
            if (key) {
              windowMinutes ??= (await getPolicy(tx, workspaceId)).idemWindowMin;
              const earlier = await duplicateOf(tx, event, candidate.flowId, key, windowMinutes);
              if (earlier) {
                await tx.insert(routeSkips).values({
                  eventId,
                  flowId: candidate.flowId,
                  orgId: tenant.orgId,
                  workspaceId,
                  flowVersion: candidate.version,
                  reason: 'duplicate',
                  duplicateOf: earlier,
                });
                skip(candidate.flowId, 'duplicate');
                continue;
              }
            }

            await tx.insert(runs).values({
              id: runId,
              orgId: tenant.orgId,
              workspaceId,
              flowId: candidate.flowId,
              flowVersion: candidate.version,
              snapshot: definition as unknown as Record<string, unknown>,
              eventId,
              correlationId: event.correlationId as CorrelationId,
              hop: event.hop,
              status: 'queued',
              cursor: triggerNode.id,
              test: event.test,
              idempotencyKey: key,
              // The gateway's clock, so the D-15 window and FR-76 order follow the event time.
              createdAt: event.ts,
              updatedAt: event.ts,
            });
            await queue.send(tx, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
            result.runIds.push(runId);
          }

          if (event.name === HANDOFF_CONTRACT_NAME) {
            await handOff(tx, tenant, event, { queue, notifier: deps.notifier });
          }
          result.turnIds.push(...(await queueAgentTurns(tx, tenant, event, queue)));
          result.resumedRunIds.push(...(await resumeWaitingRuns(tx, event, queue)));

          s.setAttributes({
            'weir.route.matched': matched.length,
            'weir.route.runs': result.runIds.length,
            'weir.route.turns': result.turnIds.length,
            'weir.route.resumed': result.resumedRunIds.length,
          });
          if (result.runIds.length > 0) {
            getMeter('@weir/gateway')
              .createCounter('weir_runs_queued_total')
              .add(result.runIds.length);
          }
          if (result.turnIds.length > 0) {
            getMeter('@weir/gateway')
              .createCounter('weir_agent_turns_queued_total')
              .add(result.turnIds.length);
          }
          if (result.resumedRunIds.length > 0) {
            getMeter('@weir/gateway')
              .createCounter('weir_waits_resumed_total')
              .add(result.resumedRunIds.length);
          }
          return result;
        },
      );
    },
  };
}
