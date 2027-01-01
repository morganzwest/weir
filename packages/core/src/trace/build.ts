// Causation tree of one correlation (T2.9, SPEC FR-26, FR-78, prototype main-pages.md §4.3,
// sim-engine.md §7, D-109). Pure: the service (query.ts) reads the rows, this nests them.
//
// Every event, run and agent turn of the correlation is shown exactly once:
// - under an event: its agent turns, then the runs it triggered, then the events it caused
//   directly (an API caller's `causationId`, a replay of a mid-chain event, or an event whose
//   `meta.fromRun` / `meta.viaTurn` names a run or turn that is not in the set);
// - under a turn: the events with `meta.viaTurn` = the turn (contract calls);
// - under a run: the events with `meta.fromRun` = the run (emit steps).
// Roots are events with no causation, or whose cause is not in the set, that no run or turn
// claims. Anything still unvisited (only possible with damaged data) is appended as a root, so
// the tree never loses a row and never loops. Siblings are in time order (ID breaks ties).

type TraceEventStatus = 'accepted' | 'blocked';
/**
 * FR-43 outcomes of an agent turn (T3.8, D-123), as the trace words them: `working` until the turn
 * settles, `answered` from knowledge, `replied` without knowledge, `called` a contract the gateway
 * accepted, `blocked` by the gateway, stopped at its daily budget, `failed` (no model answer) or
 * `skipped` (for example the agent was paused, or no reply was needed).
 */
export type TraceTurnOutcome =
  | 'working'
  | 'answered'
  | 'replied'
  | 'called'
  | 'blocked'
  | 'over_budget'
  | 'failed'
  | 'skipped';

/** How the trace words a stored turn (D-123). */
export function traceTurnOutcome(turn: {
  status: string;
  action: string | null;
  retrievedChunks: number;
}): TraceTurnOutcome {
  if (turn.status !== 'completed' || turn.action === null) return 'working';
  switch (turn.action) {
    case 'answered':
      return turn.retrievedChunks > 0 ? 'answered' : 'replied';
    case 'called_contract':
      return 'called';
    case 'blocked':
    case 'over_budget':
    case 'failed':
    case 'skipped':
      return turn.action;
    default:
      return 'working';
  }
}

export interface TraceEventInput {
  id: string;
  ts: string;
  name: string;
  status: TraceEventStatus;
  source: { kind: string; label: string };
  causationId: string | null;
  test: boolean;
  meta: {
    fromRun?: string | undefined;
    viaTurn?: string | undefined;
    replayOf?: string | undefined;
  };
}

export interface TraceRunInput {
  id: string;
  /** The trigger event. */
  eventId: string;
  flowId: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: string;
  test: boolean;
  createdAt: string;
}

/** An agent turn (`agent_turns`, T3.8). */
export interface TraceTurnInput {
  id: string;
  /** The event the agent was answering. */
  eventId: string;
  agentId: string;
  agentName: string;
  outcome: TraceTurnOutcome;
  ts: string;
}

export interface TraceEventNode {
  kind: 'event';
  id: string;
  ts: string;
  name: string;
  status: TraceEventStatus;
  source: { kind: string; label: string };
  test: boolean;
  replayOf: string | null;
  children: TraceNode[];
}

export interface TraceRunNode {
  kind: 'run';
  id: string;
  flowId: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: string;
  test: boolean;
  children: TraceNode[];
}

export interface TraceTurnNode {
  kind: 'turn';
  id: string;
  agentId: string;
  agentName: string;
  outcome: TraceTurnOutcome;
  children: TraceNode[];
}

export type TraceNode = TraceEventNode | TraceRunNode | TraceTurnNode;

export interface CausationTraceInput {
  events: readonly TraceEventInput[];
  runs?: readonly TraceRunInput[] | undefined;
  turns?: readonly TraceTurnInput[] | undefined;
}

const byTime =
  <T extends { id: string }>(time: (item: T) => string) =>
  (a: T, b: T) => {
    const ta = time(a);
    const tb = time(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };

function group<T>(items: readonly T[], key: (item: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k === null) continue;
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

/** Nests the events, runs and turns of one correlation by cause (see the file header). */
export function buildCausationTrace(input: CausationTraceInput): TraceNode[] {
  const events = [...input.events].sort(byTime((e) => e.ts));
  const runs = [...(input.runs ?? [])].sort(byTime((r) => r.createdAt));
  const turns = [...(input.turns ?? [])].sort(byTime((t) => t.ts));

  const eventIds = new Set(events.map((e) => e.id));
  const runIds = new Set(runs.map((r) => r.id));
  const turnIds = new Set(turns.map((t) => t.id));

  // Where each event hangs: a turn, a run, its causing event, or nowhere (a root).
  const viaTurn = (e: TraceEventInput) =>
    e.meta.viaTurn !== undefined && turnIds.has(e.meta.viaTurn) ? e.meta.viaTurn : null;
  const fromRun = (e: TraceEventInput) =>
    viaTurn(e) === null && e.meta.fromRun !== undefined && runIds.has(e.meta.fromRun)
      ? e.meta.fromRun
      : null;
  const causedBy = (e: TraceEventInput) =>
    viaTurn(e) === null &&
    fromRun(e) === null &&
    e.causationId !== null &&
    eventIds.has(e.causationId)
      ? e.causationId
      : null;

  const eventsByTurn = group(events, viaTurn);
  const eventsByRun = group(events, fromRun);
  const eventsByCause = group(events, causedBy);
  const turnsByEvent = group(turns, (t) => (eventIds.has(t.eventId) ? t.eventId : null));
  const runsByEvent = group(runs, (r) => (eventIds.has(r.eventId) ? r.eventId : null));

  const seenEvents = new Set<string>();
  const seenRuns = new Set<string>();
  const seenTurns = new Set<string>();

  const eventNodes = (list: readonly TraceEventInput[] | undefined): TraceNode[] => {
    const nodes: TraceNode[] = [];
    for (const event of list ?? []) if (!seenEvents.has(event.id)) nodes.push(eventNode(event));
    return nodes;
  };

  function runNode(run: TraceRunInput): TraceRunNode {
    seenRuns.add(run.id);
    return {
      kind: 'run',
      id: run.id,
      flowId: run.flowId,
      flowName: run.flowName,
      flowVersion: run.flowVersion,
      draftRevision: run.draftRevision,
      status: run.status,
      test: run.test,
      children: eventNodes(eventsByRun.get(run.id)),
    };
  }

  function turnNode(turn: TraceTurnInput): TraceTurnNode {
    seenTurns.add(turn.id);
    return {
      kind: 'turn',
      id: turn.id,
      agentId: turn.agentId,
      agentName: turn.agentName,
      outcome: turn.outcome,
      children: eventNodes(eventsByTurn.get(turn.id)),
    };
  }

  function eventNode(event: TraceEventInput): TraceEventNode {
    // Marked before the children are built, so a damaged chain cannot recurse forever.
    seenEvents.add(event.id);
    const children: TraceNode[] = [];
    for (const turn of turnsByEvent.get(event.id) ?? []) {
      if (!seenTurns.has(turn.id)) children.push(turnNode(turn));
    }
    for (const run of runsByEvent.get(event.id) ?? []) {
      if (!seenRuns.has(run.id)) children.push(runNode(run));
    }
    children.push(...eventNodes(eventsByCause.get(event.id)));
    return {
      kind: 'event',
      id: event.id,
      ts: event.ts,
      name: event.name,
      status: event.status,
      source: { kind: event.source.kind, label: event.source.label },
      test: event.test,
      replayOf: event.meta.replayOf ?? null,
      children,
    };
  }

  const roots: TraceNode[] = [];
  for (const event of events) {
    if (seenEvents.has(event.id)) continue;
    if (viaTurn(event) === null && fromRun(event) === null && causedBy(event) === null) {
      roots.push(eventNode(event));
    }
  }
  // Damaged data only (a run or turn whose event is missing, a cause cycle): never drop a row.
  // Orphan turns and runs first, so the events they produced still nest under them.
  for (const turn of turns) if (!seenTurns.has(turn.id)) roots.push(turnNode(turn));
  for (const run of runs) if (!seenRuns.has(run.id)) roots.push(runNode(run));
  for (const event of events) if (!seenEvents.has(event.id)) roots.push(eventNode(event));
  return roots;
}
