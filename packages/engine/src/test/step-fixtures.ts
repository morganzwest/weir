// Fixtures for the record, http and message handler unit tests (T2.5): a run context, step deps
// with a fixed clock and key, and typed nodes, all without a database.

import type { CorrelationId, EventId, FlowId, OrgId, RunId, WorkspaceId } from '@weir/db';
import type { FlowNodeOf, NodeConfig, NodeType, WeirEvent } from '@weir/schemas';
import type { RunContext, StepDeps } from '../types';

export const STEP_IDS = {
  run: 'run_01h455vb4pex5vsknk084sn02q' as RunId,
  org: 'org_01h455vb4pex5vsknk084sn02q' as OrgId,
  ws: 'ws_01h455vb4pex5vsknk084sn02q' as WorkspaceId,
  otherWs: 'ws_01h455vb4pex5vsknk084sn03r' as WorkspaceId,
  flow: 'flw_01h455vb4pex5vsknk084sn02q' as FlowId,
  event: 'evt_01h455vb4pex5vsknk084sn02q' as EventId,
  correlation: 'cor_01h455vb4pex5vsknk084sn02q' as CorrelationId,
} as const;

export const NOW = new Date('2026-12-05T10:00:00.000Z');

export function stepContext(
  options: {
    data?: Record<string, unknown>;
    steps?: Record<string, unknown>;
    test?: boolean;
    /** ADR 0009: a test run that is run for real. */
    real?: boolean;
    workspaceId?: WorkspaceId;
  } = {},
): RunContext {
  const workspaceId = options.workspaceId ?? STEP_IDS.ws;
  const event: WeirEvent = {
    id: STEP_IDS.event,
    orgId: STEP_IDS.org,
    workspaceId,
    ts: NOW.toISOString(),
    name: 'guest.checkin.early_request',
    data: options.data ?? {},
    source: { kind: 'api', label: 'Test' },
    correlationId: STEP_IDS.correlation,
    causationId: null,
    hop: 0,
    status: 'accepted',
    reason: null,
    checks: [],
    contractId: null,
    contractVersion: null,
    idempotencyKey: null,
    test: options.test ?? false,
    meta: options.real ? { testEffects: 'real' } : {},
  };
  const steps = options.steps ?? {};
  const run = {
    id: STEP_IDS.run,
    orgId: STEP_IDS.org,
    workspaceId,
    flowId: STEP_IDS.flow,
    flowName: 'Early check-in',
    flowVersion: 1,
    draftRevision: null,
    eventId: STEP_IDS.event,
    correlationId: STEP_IDS.correlation,
    hop: 0,
    test: options.test ?? false,
    startedAt: NOW.toISOString(),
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
  };
}

export function stepDeps(attempt = 1, nodeId = 'n2'): StepDeps {
  return {
    clock: { now: () => NOW },
    random: () => 0.5,
    idempotencyKey: `${STEP_IDS.run}:${nodeId}:${attempt}`,
    attempt,
    signal: new AbortController().signal,
  };
}

export function stepNode<T extends NodeType>(
  type: T,
  cfg: NodeConfig[T],
  name = 'Step',
  id = 'n2',
): FlowNodeOf<T> {
  return { id, type, name, x: 0, y: 0, cfg } as FlowNodeOf<T>;
}
