// Run flow and For each step handlers (D-244 to D-249), with a fake publisher and children handed
// in as the advancer would.

import type { EventId, FlowId, RunId, StepId } from '@weir/db';
import type { PublishInput, PublishResult } from '@weir/gateway';
import {
  CALL_COPY,
  type CallRouteResult,
  type EventCheck,
  type FlowNodeOf,
  GATEWAY_CHECK_NAMES,
  type GatewayCheckName,
  type RunStatus,
} from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { IDS, runContext, stepDeps, testEvent } from '../test/handler-context';
import type { CallContext, CallTarget, ChildRun, RunContext, RunPublisher } from '../types';
import { currentChild, foreachHandler, renderCallInput, subflowHandler } from './call';

const CHILD_FLOW = 'flw_01h455vb4pex5vsknk084sn09z' as FlowId;
const STEP = 'stp_01h455vb4pex5vsknk084sn02q' as StepId;
const runId = (n: number) => `run_01h455vb4pex5vsknk084sn${String(n).padStart(3, '0')}` as RunId;

const TARGET: CallTarget = {
  flowId: CHILD_FLOW,
  name: 'Unit check',
  status: 'active',
  published: true,
  triggerKind: 'flow',
  triggerName: 'flow.unit_check',
};

function child(n: number, status: RunStatus, patch: Partial<ChildRun> = {}): ChildRun {
  return {
    runId: runId(n),
    attempt: 1,
    item: null,
    status,
    error: status === 'failed' ? 'Work: boom' : null,
    output: status === 'completed' ? { ok: n } : null,
    ...patch,
  };
}

function withCall(
  context: RunContext,
  children: ChildRun[] = [],
  patch: Partial<CallContext> = {},
): RunContext {
  return {
    ...context,
    call: { target: TARGET, children, stepId: STEP, firstAttempt: 1, ...patch },
  };
}

function subflowNode(cfg: Partial<FlowNodeOf<'subflow'>['cfg']> = {}): FlowNodeOf<'subflow'> {
  return {
    id: 'n4',
    type: 'subflow',
    name: 'Run unit check',
    x: 0,
    y: 0,
    cfg: { flowId: CHILD_FLOW, input: { unitId: '{{ event.data.unitId }}' }, ...cfg },
  };
}

function foreachNode(cfg: Partial<FlowNodeOf<'foreach'>['cfg']> = {}): FlowNodeOf<'foreach'> {
  return {
    id: 'n5',
    type: 'foreach',
    name: 'Check each unit',
    x: 0,
    y: 0,
    cfg: {
      items: '{{ event.data.units }}',
      flowId: CHILD_FLOW,
      input: { unitId: '{{ item.id }}', reservation: '{{ event.data.unitId }}' },
      ...cfg,
    },
  };
}

function checksUntil(failing: GatewayCheckName | null): EventCheck[] {
  let after = false;
  return GATEWAY_CHECK_NAMES.map((k) => {
    if (after) return { k, ok: null, d: 'Skipped' };
    if (k === failing) {
      after = true;
      return { k, ok: false, d: 'failed' };
    }
    return { k, ok: true, d: 'ok' };
  });
}

type Answer =
  | { started: RunId }
  | { refused: string }
  | { blockedBy: GatewayCheckName; reason?: string }
  | { duplicate: true };

function publisher(answers: (input: Omit<PublishInput, 'workspaceId'>, n: number) => Answer) {
  const calls: Omit<PublishInput, 'workspaceId'>[] = [];
  const publish: RunPublisher = async (input) => {
    calls.push(input);
    const answer = answers(input, calls.length);
    const blocked =
      'blockedBy' in answer ? answer.blockedBy : 'duplicate' in answer ? 'Idempotency' : null;
    const call: CallRouteResult | undefined =
      'started' in answer
        ? { status: 'started', runId: answer.started }
        : 'refused' in answer
          ? { status: 'refused', reason: 'invalid_input', message: answer.refused }
          : undefined;
    const event = {
      ...testEvent(input.data ?? {}, 1),
      id: 'evt_01h455vb4pex5vsknk084sn03r' as EventId,
      name: input.name,
      status: blocked ? ('blocked' as const) : ('accepted' as const),
      reason: blocked ? ('reason' in answer ? (answer.reason ?? 'blocked') : 'duplicate') : null,
      checks: checksUntil(blocked),
    };
    const result: PublishResult = {
      event,
      accepted: !blocked,
      checks: event.checks,
      duplicateOf: 'duplicate' in answer ? ('evt_01h455vb4pex5vsknk084sn04s' as EventId) : null,
      routed: {
        runIds: call?.status === 'started' ? [call.runId] : [],
        turnIds: [],
        resumedRunIds: [],
        ...(call ? { call } : {}),
      },
      ledgerSeq: 1,
    };
    return result;
  };
  return { publish, calls };
}

describe('renderCallInput (D-244, D-247)', () => {
  it('renders each input, reads item only when allowed, and leaves out missing paths', () => {
    const context = runContext({ data: { unitId: 'U-1' } }).template;
    const out = renderCallInput(
      {
        unitId: '{{ event.data.unitId }}',
        nights: '{{ event.data.nights }}',
        note: 'Unit {{ item.id }}',
      },
      { ...context, item: { id: 7 } },
      true,
    );
    expect(out.value).toEqual({ unitId: 'U-1', note: 'Unit 7' });
    expect(out.warnings.map((w) => w.path)).toEqual(['event.data.nights']);
    expect(() => renderCallInput({ x: '{{ item }}' }, context, false)).toThrow(TypeError);
  });

  it('never sets a prototype key', () => {
    const out = renderCallInput({ ['__proto__']: 'x' }, runContext().template, false);
    expect(Object.getPrototypeOf(out.value)).toBe(Object.prototype);
  });
});

describe('currentChild (D-249)', () => {
  const call = (children: ChildRun[], firstAttempt = 1): CallContext => ({
    target: TARGET,
    children,
    stepId: STEP,
    firstAttempt,
  });

  it('uses the newest child of the item', () => {
    const list = [child(1, 'failed'), child(2, 'running', { attempt: 2 })];
    expect(currentChild(call(list), null)?.runId).toBe(runId(2));
    expect(currentChild(call(list), 0)).toBeUndefined();
  });

  it('keeps a child that completed before a manual retry and runs a failed one again', () => {
    expect(currentChild(call([child(1, 'completed')], 2), null)?.runId).toBe(runId(1));
    expect(currentChild(call([child(1, 'failed')], 2), null)).toBeUndefined();
    expect(currentChild(call([child(1, 'cancelled')], 2), null)).toBeUndefined();
    // In the same series a failed child is final.
    expect(currentChild(call([child(1, 'failed', { attempt: 2 })], 2), null)?.runId).toBe(runId(1));
  });
});

describe('Run flow step (D-244, D-246)', () => {
  it('starts the called flow as the run, one call per attempt, and waits for it', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(9) }));
    const outcome = await subflowHandler.run(
      subflowNode(),
      withCall(runContext({ data: { unitId: 'U-1' } })),
      stepDeps({ publish, attempt: 2 }),
    );
    expect(outcome).toMatchObject({
      kind: 'waiting',
      until: 'children',
      reason: CALL_COPY.step.waiting('Unit check'),
    });
    expect(calls).toEqual([
      {
        name: 'flow.unit_check',
        data: { unitId: 'U-1' },
        source: { kind: 'flow', id: IDS.flow, label: 'Maintenance triage' },
        principal: { kind: 'internal', service: 'flow', id: IDS.flow, workspaceId: IDS.ws },
        correlationId: IDS.correlation,
        causationId: IDS.event,
        idempotencyBasis: { kind: 'call', runId: IDS.run, nodeId: 'n4', attempt: 2 },
        meta: {
          fromRun: IDS.run,
          call: {
            flowId: CHILD_FLOW,
            parentRunId: IDS.run,
            parentStepId: STEP,
            attempt: 2,
            wait: true,
          },
        },
      },
    ]);
  });

  it('starts test children for a test run', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(9) }));
    await subflowHandler.run(
      subflowNode(),
      withCall(runContext({ test: true })),
      stepDeps({ publish }),
    );
    expect(calls[0]?.test).toBe(true);
    // ADR 0009: without a choice the child simulates changes too.
    expect(calls[0]?.meta).not.toHaveProperty('testEffects');
  });

  it('passes "Run for real" on to the children of a test run only (ADR 0009)', async () => {
    const metaOf = async (test: boolean) => {
      const { publish, calls } = publisher(() => ({ started: runId(9) }));
      const context = runContext({ test });
      const event = { ...context.event, meta: { testEffects: 'real' as const } };
      await subflowHandler.run(
        subflowNode(),
        withCall({ ...context, event }),
        stepDeps({ publish }),
      );
      return calls[0]?.meta;
    };
    expect(await metaOf(true)).toMatchObject({ testEffects: 'real' });
    expect(await metaOf(false)).not.toHaveProperty('testEffects');
  });

  it('waits while the child is active and completes with its output', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(9) }));
    const deps = stepDeps({ publish });
    const waiting = await subflowHandler.run(
      subflowNode(),
      withCall(runContext(), [child(1, 'running')]),
      deps,
    );
    expect(waiting).toMatchObject({ kind: 'waiting', until: 'children' });
    const done = await subflowHandler.run(
      subflowNode(),
      withCall(runContext(), [child(1, 'completed')]),
      deps,
    );
    expect(done).toMatchObject({
      kind: 'completed',
      output: { runId: runId(1), status: 'completed', output: { ok: 1 }, error: null },
    });
    expect(calls).toHaveLength(0);
  });

  it('fails when the child fails, or reports it with onFailure continue', async () => {
    const deps = stepDeps({ publish: publisher(() => ({ started: runId(9) })).publish });
    const failed = await subflowHandler.run(
      subflowNode(),
      withCall(runContext(), [child(1, 'failed')]),
      deps,
    );
    expect(failed).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: CALL_COPY.step.childFailed('Unit check', 'failed', 'Work: boom'),
    });
    const kept = await subflowHandler.run(
      subflowNode({ onFailure: 'continue' }),
      withCall(runContext(), [child(1, 'cancelled')]),
      deps,
    );
    expect(kept).toMatchObject({
      kind: 'completed',
      output: { runId: runId(1), status: 'cancelled', output: null },
    });
  });

  it('detached: completes at once with the started run and never waits', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(9) }));
    const outcome = await subflowHandler.run(
      subflowNode({ mode: 'detach' }),
      withCall(runContext()),
      stepDeps({ publish }),
    );
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { runId: runId(9), status: 'started' },
    });
    expect(calls[0]?.meta?.call?.wait).toBe(false);
  });

  it('fails clearly when the flow cannot be called or the gateway refuses the call', async () => {
    const deps = stepDeps({
      publish: publisher(() => ({ refused: 'Unit check input is not valid: unitId: required' }))
        .publish,
    });
    const missing = await subflowHandler.run(
      subflowNode(),
      withCall(runContext(), [], { target: null }),
      deps,
    );
    expect(missing).toMatchObject({ kind: 'failed', error: CALL_COPY.step.notFound });
    const unpublished = await subflowHandler.run(
      subflowNode(),
      withCall(runContext(), [], { target: { ...TARGET, published: false } }),
      deps,
    );
    expect(unpublished).toMatchObject({
      kind: 'failed',
      error: CALL_COPY.step.notPublished('Unit check'),
    });
    const byEvent = await subflowHandler.run(
      subflowNode(),
      withCall(runContext(), [], { target: { ...TARGET, triggerKind: 'event' } }),
      deps,
    );
    expect(byEvent).toMatchObject({
      kind: 'failed',
      error: CALL_COPY.step.notCallable('Unit check'),
    });
    const refused = await subflowHandler.run(subflowNode(), withCall(runContext()), deps);
    expect(refused).toMatchObject({ kind: 'failed', retryable: false });
    expect((refused as { error: string }).error).toContain('unitId: required');
  });

  it('retries a rate-limited call, and treats a duplicate as already started', async () => {
    const limited = await subflowHandler.run(
      subflowNode(),
      withCall(runContext()),
      stepDeps({
        publish: publisher(() => ({ blockedBy: 'Rate limit', reason: 'Rate limit exceeded' }))
          .publish,
      }),
    );
    expect(limited).toMatchObject({ kind: 'failed', retryable: true });
    const duplicate = await subflowHandler.run(
      subflowNode(),
      withCall(runContext()),
      stepDeps({ publish: publisher(() => ({ duplicate: true })).publish }),
    );
    expect(duplicate).toMatchObject({ kind: 'waiting', reason: CALL_COPY.step.duplicate });
  });

  it('fails without a publisher or context instead of throwing', async () => {
    expect(await subflowHandler.run(subflowNode(), runContext(), stepDeps())).toMatchObject({
      kind: 'failed',
      error: CALL_COPY.step.noContext,
    });
    expect(
      await subflowHandler.run(subflowNode(), withCall(runContext()), stepDeps()),
    ).toMatchObject({
      kind: 'failed',
      error: CALL_COPY.step.noPublisher,
    });
  });
});

describe('For each step (D-247)', () => {
  const units = [{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'D' }];
  const item = (index: number, status: RunStatus, patch: Partial<ChildRun> = {}) =>
    child(10 + index, status, { item: index, ...patch });

  it('starts up to the concurrency cap, in list order, with each item as input', async () => {
    const { publish, calls } = publisher((_input, n) => ({ started: runId(20 + n) }));
    const outcome = await foreachHandler.run(
      foreachNode({ concurrency: 2 }),
      withCall(runContext({ data: { units, unitId: 'R-1' } })),
      stepDeps({ publish }),
    );
    expect(outcome).toMatchObject({
      kind: 'waiting',
      until: 'children',
      reason: CALL_COPY.step.waitingItems(2, 4, 'Unit check'),
    });
    expect(calls.map((c) => c.data)).toEqual([
      { unitId: 'A', reservation: 'R-1' },
      { unitId: 'B', reservation: 'R-1' },
    ]);
    expect(calls.map((c) => c.idempotencyBasis)).toEqual([
      { kind: 'call', runId: IDS.run, nodeId: 'n5', attempt: 1, item: 0 },
      { kind: 'call', runId: IDS.run, nodeId: 'n5', attempt: 1, item: 1 },
    ]);
    expect(calls.map((c) => c.meta?.call?.item)).toEqual([0, 1]);
  });

  it('fills free slots as children finish, then completes with one result per item', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(40) }));
    const context = runContext({ data: { units } });
    const more = await foreachHandler.run(
      foreachNode({ concurrency: 2 }),
      withCall(context, [item(0, 'completed'), item(1, 'running')]),
      stepDeps({ publish }),
    );
    expect(more).toMatchObject({ kind: 'waiting' });
    expect(calls.map((c) => c.meta?.call?.item)).toEqual([2]);

    const done = await foreachHandler.run(
      foreachNode({ concurrency: 2 }),
      withCall(context, [
        item(3, 'completed'),
        item(0, 'completed'),
        item(1, 'completed'),
        item(2, 'completed'),
      ]),
      stepDeps({ publish }),
    );
    expect(done).toMatchObject({
      kind: 'completed',
      output: { total: 4, completed: 4, failed: 0 },
    });
    const output = (
      done as { output: { items: { index: number; runId: string; output: unknown }[] } }
    ).output;
    expect(output.items.map((i) => i.index)).toEqual([0, 1, 2, 3]);
    expect(output.items[3]).toEqual({
      index: 3,
      runId: runId(13),
      status: 'completed',
      output: { ok: 13 },
      error: null,
    });
  });

  it('one failed item fails the step by default, after the running ones finish', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(40) }));
    const context = runContext({ data: { units } });
    const draining = await foreachHandler.run(
      foreachNode({ concurrency: 2 }),
      withCall(context, [item(0, 'failed'), item(1, 'running')]),
      stepDeps({ publish }),
    );
    expect(draining).toMatchObject({ kind: 'waiting' });
    expect(calls).toHaveLength(0);
    const failed = await foreachHandler.run(
      foreachNode({ concurrency: 2 }),
      withCall(context, [item(0, 'failed'), item(1, 'completed')]),
      stepDeps({ publish }),
    );
    expect(failed).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: CALL_COPY.step.itemsFailed(1, 4, 0, 'Work: boom'),
    });
  });

  it('with onItemFailure continue, reports failed items and completes', async () => {
    const outcome = await foreachHandler.run(
      foreachNode({ onItemFailure: 'continue' }),
      withCall(runContext({ data: { units: units.slice(0, 2) } }), [
        item(0, 'failed'),
        item(1, 'completed'),
      ]),
      stepDeps({ publish: publisher(() => ({ started: runId(40) })).publish }),
    );
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { total: 2, completed: 1, failed: 1 },
    });
  });

  it('refuses a missing list, a value that is not a list and a list over the limit', async () => {
    const deps = stepDeps({ publish: publisher(() => ({ started: runId(40) })).publish });
    expect(await foreachHandler.run(foreachNode(), withCall(runContext()), deps)).toMatchObject({
      kind: 'failed',
      error: CALL_COPY.step.listMissing('event.data.units'),
    });
    expect(
      await foreachHandler.run(foreachNode(), withCall(runContext({ data: { units: 'A' } })), deps),
    ).toMatchObject({ kind: 'failed', error: CALL_COPY.step.notList });
    expect(
      await foreachHandler.run(
        foreachNode({ maxItems: 3 }),
        withCall(runContext({ data: { units } })),
        deps,
      ),
    ).toMatchObject({ kind: 'failed', error: CALL_COPY.step.tooMany(4, 3) });
  });

  it('completes at once for an empty list', async () => {
    const outcome = await foreachHandler.run(
      foreachNode(),
      withCall(runContext({ data: { units: [] } })),
      stepDeps({ publish: publisher(() => ({ started: runId(40) })).publish }),
    );
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { items: [], total: 0, completed: 0, failed: 0 },
    });
  });

  it('waits on a rate limit while children run, and retries when none does', async () => {
    const limited = publisher(() => ({ blockedBy: 'Rate limit' })).publish;
    const context = runContext({ data: { units } });
    expect(
      await foreachHandler.run(
        foreachNode(),
        withCall(context, [item(0, 'running')]),
        stepDeps({ publish: limited }),
      ),
    ).toMatchObject({ kind: 'waiting' });
    expect(
      await foreachHandler.run(foreachNode(), withCall(context), stepDeps({ publish: limited })),
    ).toMatchObject({ kind: 'failed', retryable: true });
  });

  it('a manual retry runs failed items again and keeps completed ones', async () => {
    const { publish, calls } = publisher(() => ({ started: runId(40) }));
    const outcome = await foreachHandler.run(
      foreachNode(),
      withCall(
        runContext({ data: { units: units.slice(0, 2) } }),
        [item(0, 'completed'), item(1, 'failed')],
        { firstAttempt: 2 },
      ),
      stepDeps({ publish, attempt: 2 }),
    );
    expect(outcome).toMatchObject({ kind: 'waiting' });
    expect(calls.map((c) => c.meta?.call)).toEqual([
      expect.objectContaining({ item: 1, attempt: 2 }),
    ]);
  });
});
