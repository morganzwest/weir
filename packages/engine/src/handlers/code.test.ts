// Unit tests for the code step handler against a scripted sandbox (no network): the request it
// sends, the capability it mints, and how sandbox answers map to step outcomes (D-100, D-108).

import type { CorrelationId, EventId, FlowId, OrgId, RunId, WorkspaceId } from '@weir/db';
import type {
  FlowNodeOf,
  SandboxExecuteRequest,
  SandboxExecuteResponse,
  WeirEvent,
} from '@weir/schemas';
import { createFakeClock } from '@weir/testing';
import { describe, expect, it } from 'vitest';
import { createCapabilityKeys } from '../capability';
import type { RunContext, StepDeps, StepOutcome } from '../types';
import { CODE_COPY, createCodeHandler, SANDBOX_OVERHEAD_MS } from './code';

const SECRET = 'sandbox-secret-for-tests-0123456789abcdef';
const keys = createCapabilityKeys('capability-secret-for-tests-0123456789');
const clock = createFakeClock('2026-12-05T10:00:00.000Z');

const RUN = 'run_01h455vb4pex5vsknk084sn02q' as RunId;
const ORG = 'org_01h455vb4pex5vsknk084sn02q' as OrgId;
const WS = 'ws_01h455vb4pex5vsknk084sn02q' as WorkspaceId;

const event = {
  id: 'evt_01h455vb4pex5vsknk084sn02q' as EventId,
  orgId: ORG,
  workspaceId: WS,
  ts: '2026-12-05T10:00:00.000Z',
  name: 'guest.checkout.late_request',
  data: { reservationId: 'AA-26001' },
  source: { kind: 'human', label: 'Console' },
  correlationId: 'cor_01h455vb4pex5vsknk084sn02q' as CorrelationId,
  causationId: null,
  hop: 0,
  status: 'accepted',
  reason: null,
  checks: [],
  contractId: null,
  contractVersion: null,
  idempotencyKey: null,
  test: false,
  meta: {},
} as WeirEvent;

const runRoot = { id: RUN, flowId: 'flw_1', flowVersion: 1, hop: 0, test: false };
const context: RunContext = {
  run: {
    id: RUN,
    orgId: ORG,
    workspaceId: WS,
    flowId: 'flw_01h455vb4pex5vsknk084sn02q' as FlowId,
    flowName: 'Late checkout',
    flowVersion: 1,
    draftRevision: null,
    eventId: event.id as EventId,
    correlationId: event.correlationId as CorrelationId,
    hop: 0,
    test: false,
    startedAt: '2026-12-05T10:00:00.000Z',
  },
  event,
  steps: { 'Look up reservation': { unit: '4B' } },
  template: { event, steps: { 'Look up reservation': { unit: '4B' } }, run: runRoot },
  timeZone: 'Europe/London',
};

const node = (cfg: Partial<FlowNodeOf<'code'>['cfg']> = {}): FlowNodeOf<'code'> => ({
  id: 'n3',
  type: 'code',
  name: 'Check readiness',
  x: 0,
  y: 0,
  cfg: { source: 'export default ({ steps }) => steps', ...cfg },
});

const deps = (signal = new AbortController().signal): StepDeps => ({
  clock,
  random: () => 0.5,
  idempotencyKey: `${RUN}:n3:1`,
  attempt: 2,
  signal,
});

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: SandboxExecuteRequest;
}

/** A fetch that answers each call with the next scripted response. */
function sandbox(...answers: (Response | Error)[]) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    sent.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as SandboxExecuteRequest,
    });
    const next = answers.shift();
    if (!next) throw new Error('no scripted answer');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  const handler = createCodeHandler({
    sandboxUrl: 'http://sandbox:8080',
    sandboxSecret: SECRET,
    callbackUrl: 'http://engine:3003/v1/capability/fetch',
    capabilities: keys,
    fetchImpl,
    sleep: async () => undefined,
  });
  return { handler, sent };
}

const ok = (value: unknown, logs: SandboxExecuteResponse['logs'] = []): Response =>
  Response.json({ ok: true, value, logs, durationMs: 12 });
const err = (error: Extract<SandboxExecuteResponse, { ok: false }>['error']): Response =>
  Response.json({ ok: false, error, logs: [], durationMs: 10_001 });

const problem = (status: number) =>
  new Response(JSON.stringify({ status }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'retry-after': '1' },
  });

describe('code handler (SPEC §7.5)', () => {
  it('posts source and { event, steps, run } with the shared secret and completes with the value', async () => {
    const { handler, sent } = sandbox(
      ok({ ready: true }, [{ level: 'info', message: 'checking 4B', atMs: 3 }]),
    );
    const outcome = await handler.run(node({ timeoutMs: 2_000 }), context, deps());

    expect(outcome).toEqual({
      kind: 'completed',
      output: { ready: true },
      input: { timeoutMs: 2_000, connectionIds: [] },
      logs: [
        { level: 'info', msg: 'checking 4B' },
        { level: 'debug', msg: 'Code ran in 12 ms' },
      ],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('http://sandbox:8080/execute');
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(sent[0]?.body).toEqual({
      source: 'export default ({ steps }) => steps',
      input: { event, steps: context.steps, run: runRoot },
      timeoutMs: 2_000,
      memoryMb: 128,
    });
  });

  it('defaults to the 10 s limit and gives the advancer room for queueing', () => {
    const { handler } = sandbox();
    expect(handler.timeoutMs?.(node())).toBe(10_000 + SANDBOX_OVERHEAD_MS + 5_000);
    expect(handler.timeoutMs?.(node({ timeoutMs: 500 }))).toBe(500 + SANDBOX_OVERHEAD_MS + 5_000);
  });

  it('stores null when the code returns nothing (the sandbox sends null)', async () => {
    const { handler } = sandbox(ok(null));
    expect(await handler.run(node(), context, deps())).toMatchObject({
      kind: 'completed',
      output: null,
    });
  });

  it('mints a short-lived capability bound to runId:nodeId:attempt and the step connections', async () => {
    const { handler, sent } = sandbox(ok(1));
    await handler.run(
      node({ timeoutMs: 3_000, connectionIds: ['con_pms', 'con_pay'] }),
      context,
      deps(),
    );
    const capability = sent[0]?.body.capability;
    expect(capability).toMatchObject({
      callbackUrl: 'http://engine:3003/v1/capability/fetch',
      connectionIds: ['con_pms', 'con_pay'],
    });
    const verified = keys.verify(capability?.token ?? '', clock.nowMs());
    expect(verified).toEqual({
      ok: true,
      claims: {
        orgId: ORG,
        workspaceId: WS,
        runId: RUN,
        nodeId: 'n3',
        attempt: 2,
        idempotencyKey: `${RUN}:n3:1`,
        connectionIds: ['con_pms', 'con_pay'],
        simulate: false,
        expiresAt: clock.nowMs() + 3_000 + 10_000,
      },
    });
    // Expired once the step's time is up.
    expect(keys.verify(capability?.token ?? '', clock.nowMs() + 13_000).ok).toBe(false);
  });

  it('mints a simulating capability for a test run, unless it is run for real (ADR 0009)', async () => {
    const simulateOf = async (meta: WeirEvent['meta']) => {
      const { handler, sent } = sandbox(ok(1));
      await handler.run(
        node({ connectionIds: ['con_pms'] }),
        { ...context, run: { ...context.run, test: true }, event: { ...event, test: true, meta } },
        deps(),
      );
      const verified = keys.verify(sent[0]?.body.capability?.token ?? '', clock.nowMs());
      return verified.ok && verified.claims.simulate;
    };
    expect(await simulateOf({})).toBe(true);
    expect(await simulateOf({ testEffects: 'real' })).toBe(false);
  });

  it('records the calls a test run simulated, also when the code then fails', async () => {
    const simulated = [
      { connectionId: 'con_pms', method: 'POST', path: '/bookings', headers: [], body: { n: 1 } },
    ];
    const answers = [
      Response.json({ ok: true, value: 1, logs: [], durationMs: 5, simulated }),
      Response.json({
        ok: false,
        error: { code: 'runtime_error', name: 'Error', message: 'boom' },
        logs: [],
        durationMs: 5,
        simulated,
      }),
    ];
    for (const answer of answers) {
      const { handler } = sandbox(answer);
      const outcome = await handler.run(node({ connectionIds: ['con_pms'] }), context, deps());
      expect(outcome.input).toMatchObject({ simulatedRequests: simulated });
      expect(outcome.logs?.at(-1)).toEqual({ level: 'info', msg: CODE_COPY.simulated(1) });
    }
  });

  it('sends no capability when the step has no connections', async () => {
    const { handler, sent } = sandbox(ok(1));
    await handler.run(node({ connectionIds: [] }), context, deps());
    expect(sent[0]?.body).not.toHaveProperty('capability');
  });

  describe('failures (D-108 retry rules)', () => {
    const cases: [string, Response, boolean, boolean][] = [
      // [label, answer, usesConnections, retryable]
      ['timeout of pure code', err({ code: 'timeout', message: 'ran too long' }), false, false],
      ['timeout of code that calls services', err({ code: 'timeout', message: 'x' }), true, true],
      [
        'runtime error of pure code',
        err({ code: 'runtime_error', name: 'TypeError', message: 'x' }),
        false,
        false,
      ],
      [
        'runtime error of code that calls services',
        err({ code: 'runtime_error', message: 'x' }),
        true,
        true,
      ],
      [
        'refused weir.fetch',
        err({ code: 'runtime_error', name: 'WeirFetchError', message: 'x' }),
        true,
        true,
      ],
      [
        'programming error in code that calls services',
        err({ code: 'runtime_error', name: 'TypeError', message: 'x' }),
        true,
        false,
      ],
      ['memory limit', err({ code: 'memory_limit', message: 'x' }), true, false],
      ['compile error', err({ code: 'compile_error', message: 'x' }), true, false],
      ['invalid source', err({ code: 'invalid_source', message: 'x' }), true, false],
      ['invalid result', err({ code: 'invalid_result', message: 'x' }), true, false],
      ['result too large', err({ code: 'result_too_large', message: 'x' }), true, false],
      ['sandbox internal error', err({ code: 'internal_error', message: 'x' }), false, true],
      ['secret refused', problem(401), false, false],
      ['request refused', problem(400), false, false],
      ['sandbox crashed', problem(500), false, true],
      ['unreadable answer', new Response('<html>', { status: 200 }), false, true],
    ];
    for (const [label, answer, usesConnections, retryable] of cases) {
      it(`${label}: ${retryable ? 'retryable' : 'not retryable'}`, async () => {
        const { handler } = sandbox(answer);
        const outcome = await handler.run(
          node(usesConnections ? { connectionIds: ['con_pms'] } : {}),
          context,
          deps(),
        );
        expect(outcome).toMatchObject({ kind: 'failed', retryable });
      });
    }

    it('words errors for the run page', async () => {
      const run = async (answer: Response) =>
        (await sandbox(answer).handler.run(node(), context, deps())) as Extract<
          StepOutcome,
          { kind: 'failed' }
        >;
      expect(
        (
          await run(
            err({ code: 'runtime_error', name: 'TypeError', message: 'x is not a function' }),
          )
        ).error,
      ).toBe('TypeError: x is not a function');
      expect(
        (await run(err({ code: 'runtime_error', name: 'Error', message: 'No room' }))).error,
      ).toBe('No room');
      expect((await run(err({ code: 'compile_error', message: '1:4 Expected ";"' }))).error).toBe(
        'The code does not compile: 1:4 Expected ";"',
      );
      expect((await run(problem(401))).error).toBe(CODE_COPY.misconfigured);
    });

    it('retries a busy sandbox, then reports it as retryable', async () => {
      const busy = sandbox(problem(503), ok({ done: true }));
      expect(await busy.handler.run(node(), context, deps())).toMatchObject({
        kind: 'completed',
        output: { done: true },
      });
      expect(busy.sent).toHaveLength(2);

      const always = sandbox(problem(503), problem(503), problem(503));
      expect(await always.handler.run(node(), context, deps())).toMatchObject({
        kind: 'failed',
        error: CODE_COPY.busy,
        retryable: true,
      });
      expect(always.sent).toHaveLength(3);
    });

    it('reports an unreachable sandbox as retryable', async () => {
      const { handler } = sandbox(new TypeError('fetch failed'));
      expect(await handler.run(node(), context, deps())).toEqual({
        kind: 'failed',
        error: CODE_COPY.unreachable,
        retryable: true,
        input: { timeoutMs: 10_000, connectionIds: [] },
      });
    });

    it('reports a step that ran out of time while waiting as retryable', async () => {
      const controller = new AbortController();
      controller.abort();
      const { handler } = sandbox(new DOMException('aborted', 'AbortError'));
      expect(await handler.run(node(), context, deps(controller.signal))).toMatchObject({
        kind: 'failed',
        error: CODE_COPY.noAnswer,
        retryable: true,
      });
    });

    it('refuses source and input the sandbox would refuse, without calling it', async () => {
      const { handler, sent } = sandbox();
      expect(
        await handler.run(node({ source: `// ${'é'.repeat(40_000)}` }), context, deps()),
      ).toMatchObject({ kind: 'failed', error: CODE_COPY.sourceTooLarge, retryable: false });
      const huge = { ...context, steps: { big: 'x'.repeat(4 * 1024 * 1024) } };
      expect(await handler.run(node(), huge, deps())).toMatchObject({
        kind: 'failed',
        error: CODE_COPY.inputTooLarge,
        retryable: false,
      });
      expect(sent).toHaveLength(0);
    });
  });
});
