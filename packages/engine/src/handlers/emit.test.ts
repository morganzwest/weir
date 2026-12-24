// Emit step handler (T2.7, FR-20, FR-67, §6.3 emit, D-18, D-19).

import type { EventId } from '@weir/db';
import type { PublishInput, PublishResult } from '@weir/gateway';
import {
  type EventCheck,
  type FlowNodeOf,
  GATEWAY_CHECK_NAMES,
  type GatewayCheckName,
  ValidationFailed,
  type WeirEvent,
} from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { IDS, runContext, stepDeps, testEvent } from '../test/handler-context';
import type { RunPublisher } from '../types';
import { EMIT_COPY, emitHandler } from './emit';

const PUBLISHED = 'evt_01h455vb4pex5vsknk084sn03r' as EventId;
const EARLIER = 'evt_01h455vb4pex5vsknk084sn04s' as EventId;

function emitNode(cfg: Partial<FlowNodeOf<'emit'>['cfg']> = {}): FlowNodeOf<'emit'> {
  return {
    id: 'n4',
    type: 'emit',
    name: 'Request contractor dispatch',
    x: 0,
    y: 0,
    cfg: { event: 'maintenance.dispatch.requested', ...cfg },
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

function result(
  input: Omit<PublishInput, 'workspaceId'>,
  options: { blockedBy?: GatewayCheckName; reason?: string; duplicateOf?: EventId } = {},
): PublishResult {
  const blocked = options.blockedBy ?? null;
  const event: WeirEvent = {
    ...testEvent(input.data ?? {}, 1),
    id: PUBLISHED,
    name: input.name,
    source: input.source,
    causationId: input.causationId ?? null,
    status: blocked ? 'blocked' : 'accepted',
    reason: blocked ? (options.reason ?? 'blocked') : null,
    checks: checksUntil(blocked),
    meta: input.meta ?? {},
  };
  return {
    event,
    accepted: !blocked,
    checks: event.checks,
    duplicateOf: options.duplicateOf ?? null,
    routed: {
      runIds: blocked ? [] : ['run_01h455vb4pex5vsknk084sn05t'],
      turnIds: [],
      resumedRunIds: [],
    },
    ledgerSeq: 7,
  };
}

function publisher(
  answer: (input: Omit<PublishInput, 'workspaceId'>) => PublishResult | Promise<PublishResult>,
) {
  const calls: Omit<PublishInput, 'workspaceId'>[] = [];
  const publish: RunPublisher = vi.fn(async (input) => {
    calls.push(input);
    return answer(input);
  });
  return { publish, calls };
}

const data = {
  workOrderId: '{{ steps["Create work order"].workOrderId }}',
  unit: '{{ event.data.unit }}',
  severity: '{{ steps["Classify severity"].decision }}',
  nights: '{{ event.data.nights }}',
};

const context = () =>
  runContext({
    data: { unit: '4B', nights: 3, guestName: 'Ada Lovelace' },
    steps: {
      'Create work order': { workOrderId: 'WO-5012' },
      'Classify severity': { decision: 'urgent' },
    },
  });

describe('emit step (FR-20, D-18, D-19)', () => {
  it('publishes through the gateway as the flow, in the same correlation, caused by the trigger event', async () => {
    const { publish, calls } = publisher((input) => result(input));
    const outcome = await emitHandler.run(emitNode({ data }), context(), stepDeps({ publish }));

    expect(calls).toEqual([
      {
        name: 'maintenance.dispatch.requested',
        data: { workOrderId: 'WO-5012', unit: '4B', severity: 'urgent', nights: 3 },
        source: { kind: 'flow', id: IDS.flow, label: 'Maintenance triage' },
        principal: { kind: 'internal', service: 'flow', id: IDS.flow, workspaceId: IDS.ws },
        correlationId: IDS.correlation,
        causationId: IDS.event,
        idempotencyBasis: { kind: 'emit', runId: IDS.run, nodeId: 'n4', attempt: 1 },
        meta: { fromRun: IDS.run },
      },
    ]);
    expect(outcome).toEqual({
      kind: 'completed',
      output: {
        eventId: PUBLISHED,
        event: 'maintenance.dispatch.requested',
        status: 'accepted',
        hop: 1,
        runIds: ['run_01h455vb4pex5vsknk084sn05t'],
      },
      input: {
        event: 'maintenance.dispatch.requested',
        data: { workOrderId: 'WO-5012', unit: '4B', severity: 'urgent', nights: 3 },
      },
      logs: [{ level: 'info', msg: 'Published maintenance.dispatch.requested at hop 1' }],
    });
  });

  it('sends an empty payload when data is omitted, plus the topic when set (D-18)', async () => {
    const { publish, calls } = publisher((input) => result(input));
    await emitHandler.run(emitNode(), context(), stepDeps({ publish }));
    await emitHandler.run(
      emitNode({ event: 'guest.reply.requested', topic: 'maintenance' }),
      context(),
      stepDeps({ publish }),
    );
    await emitHandler.run(
      emitNode({
        event: 'guest.reply.requested',
        topic: 'welcome',
        data: { unit: '{{ event.data.unit }}' },
      }),
      context(),
      stepDeps({ publish }),
    );
    expect(calls.map((c) => c.data)).toEqual([
      {},
      { topic: 'maintenance' },
      { unit: '4B', topic: 'welcome' },
    ]);
  });

  it('uses the attempt in the derived idempotency basis', async () => {
    const { publish, calls } = publisher((input) => result(input));
    await emitHandler.run(emitNode(), context(), stepDeps({ publish, attempt: 3 }));
    expect(calls[0]?.idempotencyBasis).toEqual({
      kind: 'emit',
      runId: IDS.run,
      nodeId: 'n4',
      attempt: 3,
    });
  });

  it('logs a warning, without values, for every missing path and sends null', async () => {
    const { publish, calls } = publisher((input) => result(input));
    const outcome = await emitHandler.run(
      emitNode({ data: { contractor: '{{ steps["Choose contractor"].contractor }}' } }),
      context(),
      stepDeps({ publish }),
    );
    expect(calls[0]?.data).toEqual({ contractor: null });
    expect(outcome.logs?.[0]).toEqual({
      level: 'warn',
      msg: 'steps["Choose contractor"].contractor was not found; used null instead.',
    });
  });

  it('does not publish in a test run (FR-67)', async () => {
    const { publish, calls } = publisher((input) => result(input));
    const outcome = await emitHandler.run(
      emitNode({ data }),
      runContext({ test: true, data: { unit: '4B', nights: 3 } }),
      stepDeps({ publish }),
    );
    expect(calls).toEqual([]);
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { dryRun: true, event: 'maintenance.dispatch.requested' },
      input: { event: 'maintenance.dispatch.requested' },
      logs: expect.arrayContaining([{ level: 'info', msg: EMIT_COPY.dryRun }]),
    });
  });

  it('fails without retry when the gateway blocks for a lasting reason (D-19)', async () => {
    for (const check of [
      'Hop limit',
      'Schema',
      'Permission',
      'Authentication',
      'Agent chain',
    ] as const) {
      const reason = `${check} says no`;
      const { publish } = publisher((input) => result(input, { blockedBy: check, reason }));
      const outcome = await emitHandler.run(emitNode(), context(), stepDeps({ publish }));
      expect(outcome).toMatchObject({
        kind: 'failed',
        error: `Gateway blocked maintenance.dispatch.requested: ${reason}`,
        retryable: false,
      });
    }
  });

  it('fails with retry when the gateway blocks for rate limit or budget (D-19)', async () => {
    for (const check of ['Rate limit', 'Budget'] as const) {
      const { publish } = publisher((input) =>
        result(input, { blockedBy: check, reason: 'later' }),
      );
      const outcome = await emitHandler.run(emitNode(), context(), stepDeps({ publish }));
      expect(outcome).toMatchObject({ kind: 'failed', retryable: true });
    }
  });

  it('treats a duplicate of its own derived key as published (D-06, D-19)', async () => {
    const { publish } = publisher((input) =>
      result(input, { blockedBy: 'Idempotency', reason: 'Duplicate', duplicateOf: EARLIER }),
    );
    const outcome = await emitHandler.run(emitNode(), context(), stepDeps({ publish }));
    expect(outcome).toEqual({
      kind: 'completed',
      output: {
        eventId: EARLIER,
        event: 'maintenance.dispatch.requested',
        status: 'accepted',
        duplicate: true,
      },
      input: { event: 'maintenance.dispatch.requested', data: {} },
      logs: [{ level: 'info', msg: EMIT_COPY.duplicate }],
    });
  });

  it('fails without retry when the gateway refuses the input', async () => {
    const { publish } = publisher(() => {
      throw new ValidationFailed('The event is not valid.', [
        { path: 'data', message: 'Data is larger than 256 KB' },
      ]);
    });
    const outcome = await emitHandler.run(emitNode(), context(), stepDeps({ publish }));
    expect(outcome).toMatchObject({
      kind: 'failed',
      error: 'Gateway refused maintenance.dispatch.requested: data: Data is larger than 256 KB',
      retryable: false,
    });
  });

  it('lets infrastructure errors through, so the advancer retries the attempt', async () => {
    const { publish } = publisher(() => {
      throw new Error('connection reset');
    });
    await expect(emitHandler.run(emitNode(), context(), stepDeps({ publish }))).rejects.toThrow(
      'connection reset',
    );
  });

  it('fails without retry when no publisher is wired', async () => {
    const outcome = await emitHandler.run(emitNode(), context(), stepDeps());
    expect(outcome).toMatchObject({
      kind: 'failed',
      error: EMIT_COPY.noPublisher,
      retryable: false,
    });
  });
});
