// Shared fixtures for handler unit tests: a run context and step deps without a database.

import type { CorrelationId, EventId, FlowId, OrgId, RunId, WorkspaceId } from '@weir/db';
import {
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  type FlowNode,
  flowDefinitionSchema,
  type WeirEvent,
} from '@weir/schemas';
import type { RunContext, StepDeps } from '../types';

export const IDS = {
  run: 'run_01h455vb4pex5vsknk084sn02q' as RunId,
  org: 'org_01h455vb4pex5vsknk084sn02q' as OrgId,
  ws: 'ws_01h455vb4pex5vsknk084sn02q' as WorkspaceId,
  flow: 'flw_01h455vb4pex5vsknk084sn02q' as FlowId,
  event: 'evt_01h455vb4pex5vsknk084sn02q' as EventId,
  correlation: 'cor_01h455vb4pex5vsknk084sn02q' as CorrelationId,
} as const;

export function testEvent(data: Record<string, unknown>, hop = 0): WeirEvent {
  return {
    id: IDS.event,
    orgId: IDS.org,
    workspaceId: IDS.ws,
    ts: '2026-12-05T10:00:00.000Z',
    name: 'guest.issue.report',
    data,
    source: { kind: 'human', label: 'Console' },
    correlationId: IDS.correlation,
    causationId: null,
    hop,
    status: 'accepted',
    reason: null,
    checks: [],
    contractId: null,
    contractVersion: null,
    idempotencyKey: null,
    test: false,
    meta: {},
  };
}

/** A valid definition: trigger -> each node in turn through `out` (condition -> `true`). */
export function definitionOf(nodes: readonly FlowNode[]): FlowDefinition {
  const all = [
    {
      id: 'n1',
      type: 'trigger',
      name: 'Trigger',
      x: 0,
      y: 0,
      cfg: { kind: 'event', name: 'guest.issue.report' },
    },
    ...nodes,
  ];
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger: { kind: 'event', name: 'guest.issue.report' },
    settings: DEFAULT_FLOW_SETTINGS,
    nodes: all,
    edges: all.slice(1).map((n, i) => {
      const from = all[i] as { id: string; type: string };
      const port = from.type === 'condition' ? 'true' : 'out';
      return { id: `${from.id}-${n.id}-${port}`, from: from.id, to: n.id, port };
    }),
  });
}

export function runContext(
  options: {
    data?: Record<string, unknown>;
    steps?: Record<string, unknown>;
    test?: boolean;
    hop?: number;
    definition?: FlowDefinition;
  } = {},
): RunContext {
  const event = testEvent(options.data ?? {}, options.hop ?? 0);
  const steps = options.steps ?? {};
  const run = {
    id: IDS.run,
    orgId: IDS.org,
    workspaceId: IDS.ws,
    flowId: IDS.flow,
    flowName: 'Maintenance triage',
    flowVersion: 1,
    draftRevision: null,
    eventId: IDS.event,
    correlationId: IDS.correlation,
    hop: options.hop ?? 0,
    test: options.test ?? false,
    startedAt: '2026-12-05T10:00:00.000Z',
  };
  return {
    run,
    event,
    steps,
    template: {
      event,
      steps,
      run: {
        id: run.id,
        flowId: run.flowId,
        flowVersion: run.flowVersion,
        correlationId: run.correlationId,
        hop: run.hop,
        test: run.test,
        startedAt: run.startedAt,
      },
    },
    timeZone: 'Europe/London',
    ...(options.definition ? { definition: options.definition } : {}),
  };
}

export function stepDeps(extra: Partial<StepDeps> = {}): StepDeps {
  return {
    clock: { now: () => new Date('2026-12-05T10:00:00.000Z') },
    random: () => 0.5,
    idempotencyKey: `${IDS.run}:n4:1`,
    attempt: 1,
    signal: new AbortController().signal,
    ...extra,
  };
}
