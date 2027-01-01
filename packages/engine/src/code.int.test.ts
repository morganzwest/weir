// Code steps end to end (BUILD_PLAN T2.6 part B, SPEC §7.5, SEC-05, D-62, D-100): the real advancer
// against Postgres runs flows whose code steps execute in the real sandbox container, which calls
// back to the engine's capability server for `weir.fetch`.
//
//   advancer (host) --POST /execute, shared secret, traceparent--> sandbox container
//   sandbox --POST /v1/capability/fetch, capability token, traceparent--> capability server (host)
//
// The sandbox runs with the production hardening (read-only, non-root, no capabilities, memory and
// pid limits). Unlike production it sits on a plain bridge network with a published port, so the
// test process can be its engine; its isolation from the network is proven by apps/sandbox's own
// integration test. The image is `WEIR_TEST_SANDBOX_IMAGE` when set, otherwise
// apps/sandbox/Dockerfile built here (layer cache makes rebuilds quick).

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SpanKind } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { closeDatabase, configureDatabase, runMigrations } from '@weir/db';
import type { SandboxExecuteRequest } from '@weir/schemas';
import { initTelemetry } from '@weir/telemetry';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCapabilityKeys } from './capability';
import { CAPABILITY_CALLBACK_PATH, createCapabilityServer } from './capability-server';
import { type ConnectionCall, ConnectionCallError } from './connection-fetcher';
import { createCodeHandler } from './handlers/code';
import {
  drain,
  FakeQueue,
  linearFlow,
  makeTenant,
  publishFlow,
  runOf,
  stepsOf,
  trigger,
} from './test/harness';
import type { EngineDeps } from './types';

const exporter = new InMemorySpanExporter();
const telemetry = initTelemetry('weir-engine-code-test', {
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
  metricReaders: [],
  logLevel: 'error',
});

const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (
    await run('docker', args, {
      env: { ...process.env, DOCKER_BUILDKIT: '1', MSYS_NO_PATHCONV: '1' },
      maxBuffer: 32 * 1024 * 1024,
    })
  ).stdout.trim();

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const dockerfile = fileURLToPath(new URL('../../../apps/sandbox/Dockerfile', import.meta.url));
const suffix = randomBytes(4).toString('hex');
const sandboxName = `weir-code-sbx-${suffix}`;
const SANDBOX_SECRET = randomBytes(24).toString('hex');
const keys = createCapabilityKeys(randomBytes(24).toString('hex'));
const clock = createFakeClock('2026-12-05T10:00:00.000Z');

let pg: TestPostgres;
let queue: FakeQueue;
let sandboxUrl = '';
let callbackUrl = '';
const callbackServer = createCapabilityServer({
  keys,
  clock,
  connections: {
    fetch: async (call) => {
      connectionCalls.push(call);
      if (call.connectionId === 'con_down') {
        throw new ConnectionCallError('unavailable', 'The PMS is not answering.');
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: { reservation: call.request.path.split('/').pop(), apartmentReady: true },
      };
    },
  },
});
const connectionCalls: ConnectionCall[] = [];
/** Every POST /execute body the handler sent, to replay its capability token later. */
const executed: SandboxExecuteRequest[] = [];

async function imageUnderTest(): Promise<string> {
  const preset = process.env.WEIR_TEST_SANDBOX_IMAGE;
  if (preset) return preset;
  const tag = 'weir-sandbox:test';
  await docker('build', '--quiet', '--file', dockerfile, '--tag', tag, repoRoot);
  return tag;
}

async function waitForHealth(url: string): Promise<void> {
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`sandbox did not become healthy: ${await docker('logs', sandboxName)}`);
}

beforeAll(async () => {
  const [postgres, image] = await Promise.all([
    startPostgres({ migrate: runMigrations }),
    imageUnderTest(),
  ]);
  pg = postgres;
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });

  // Docker Desktop forwards host.docker.internal to the host's loopback; Linux CI reaches the
  // host through the bridge gateway, so listen there too.
  const bindHost = process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1';
  await new Promise<void>((resolve) => callbackServer.listen(0, bindHost, resolve));
  const callbackPort = (callbackServer.address() as AddressInfo).port;
  callbackUrl = `http://host.docker.internal:${callbackPort}${CAPABILITY_CALLBACK_PATH}`;

  await docker(
    'run',
    '--detach',
    '--name',
    sandboxName,
    '--publish',
    '127.0.0.1::8080',
    '--add-host',
    'host.docker.internal:host-gateway',
    '--read-only',
    '--tmpfs',
    '/tmp:size=16m',
    '--user',
    '10001:10001',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--memory',
    '1g',
    '--cpus',
    '1',
    '--pids-limit',
    '256',
    '--env',
    'SANDBOX_HOST=0.0.0.0',
    '--env',
    `SANDBOX_SECRET=${SANDBOX_SECRET}`,
    '--env',
    'OTEL_SDK_DISABLED=true',
    image,
  );
  const mapped = await docker('port', sandboxName, '8080/tcp');
  const port = mapped.split('\n')[0]?.split(':').pop();
  sandboxUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(sandboxUrl);
});

afterAll(async () => {
  await docker('rm', '--force', sandboxName).catch(() => undefined);
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
  await closeDatabase();
  await pg?.stop();
  await telemetry.shutdown();
});

beforeEach(() => {
  clock.set('2026-12-05T10:00:00.000Z');
  queue = new FakeQueue(clock);
  connectionCalls.length = 0;
  executed.length = 0;
  exporter.reset();
});

function deps(): EngineDeps {
  const recordingFetch: typeof fetch = async (url, init) => {
    executed.push(JSON.parse(String(init?.body)) as SandboxExecuteRequest);
    return fetch(url, init);
  };
  const code = createCodeHandler({
    sandboxUrl,
    sandboxSecret: SANDBOX_SECRET,
    callbackUrl,
    capabilities: keys,
    fetchImpl: recordingFetch,
  });
  return { clock, random: () => 0.5, handlers: { code }, queue };
}

/** Publishes a one-code-step flow, triggers it and works it to the end. */
async function runCode(cfg: Record<string, unknown>, retries = 0) {
  const t = await makeTenant();
  await publishFlow(
    t,
    linearFlow(
      [
        { id: 'a', name: 'Seed', cfg: { source: 'export default () => ({ unit: "4B" })' } },
        { id: 'b', name: 'Check readiness', cfg },
      ],
      { retries },
    ),
  );
  const [runId] = await trigger(t, clock, queue, { reservationId: 'AA-26001', amount: 180 });
  if (!runId) throw new Error('no run');
  await drain(queue, clock, deps(), { untilIdle: true });
  const steps = await stepsOf(t, runId);
  return { t, runId, run: await runOf(t, runId), step: steps.find((s) => s.nodeId === 'b') };
}

describe('code steps in the sandbox (SPEC §7.5)', () => {
  it('runs TypeScript with { event, steps, run } and checkpoints the value and console', async () => {
    const { run, step, runId } = await runCode({
      source: `
        type Input = { event: { data: { reservationId: string; amount: number } }; steps: Record<string, { unit: string }>; run: { id: string } };
        export default async ({ event, steps, run }: Input) => {
          console.log("checking", steps["Seed"].unit);
          return { reservation: event.data.reservationId, refund: event.data.amount / 2, unit: steps["Seed"].unit, sameRun: run.id };
        };`,
    });
    expect(run).toMatchObject({ status: 'completed', error: null });
    expect(step).toMatchObject({
      status: 'completed',
      attempt: 1,
      output: { reservation: 'AA-26001', refund: 90, unit: '4B', sameRun: runId },
    });
    expect(step?.logs.map((l: { msg: string }) => l.msg)).toEqual(
      expect.arrayContaining(['checking 4B', expect.stringMatching(/^Code ran in \d+ ms$/)]),
    );
    // No capability for a step without connections.
    expect(executed.every((body) => body.capability === undefined)).toBe(true);
  });

  it('fails an infinite loop at its time limit without retrying pure code', async () => {
    const { run, step } = await runCode(
      { source: 'export default () => { for (;;) {} }', timeoutMs: 500 },
      3,
    );
    expect(step).toMatchObject({
      status: 'failed',
      attempt: 1,
      error: 'The code ran for longer than 0.5 seconds and was stopped.',
    });
    expect(run).toMatchObject({
      status: 'failed',
      error: 'Check readiness: The code ran for longer than 0.5 seconds and was stopped.',
    });
  });

  it('retries a timeout of code that calls connections, then fails', async () => {
    const { run, step } = await runCode(
      {
        source: `export default async () => { await weir.fetch("con_pms", { path: "/r/1" }); for (;;) {} }`,
        timeoutMs: 1_000,
        connectionIds: ['con_pms'],
      },
      1,
    );
    expect(step).toMatchObject({ status: 'failed', attempt: 2 });
    expect(run.status).toBe('failed');
    // One call per attempt; the same request keeps its key, so the service applies it once (ADR 0007).
    expect(connectionCalls.map((c) => c.attempt)).toEqual([1, 2]);
    expect(connectionCalls[0]?.idempotencyKey).toMatch(/:b:1:[0-9a-f]{16}$/);
    expect(connectionCalls[1]?.idempotencyKey).toBe(connectionCalls[0]?.idempotencyKey);
  });

  it('stops a memory bomb without retrying', async () => {
    const { step } = await runCode(
      {
        source: 'export default () => { const a = []; for (;;) a.push(new Array(1e6).fill(1)); }',
      },
      2,
    );
    expect(step).toMatchObject({ status: 'failed', attempt: 1 });
    expect(step?.error).toMatch(/more than 128 MB/);
  });
});

describe('weir.fetch capability scoping (SPEC §7.5, SEC-05)', () => {
  it("calls a granted connection through the engine in the run's tenant", async () => {
    const { t, run, step, runId } = await runCode({
      source: `export default async () => {
        const res = await weir.fetch("con_pms", { method: "GET", path: "/reservations/AA-26001", query: { full: true } });
        return { status: res.status, body: res.body };
      }`,
      connectionIds: ['con_pms'],
    });
    expect(run.status).toBe('completed');
    expect(step?.output).toEqual({
      status: 200,
      body: { reservation: 'AA-26001', apartmentReady: true },
    });
    expect(connectionCalls).toHaveLength(1);
    expect(connectionCalls[0]).toMatchObject({
      tenant: { orgId: t.orgId, workspaceIds: [t.ws] },
      runId,
      nodeId: 'b',
      attempt: 1,
      connectionId: 'con_pms',
      request: { method: 'GET', path: '/reservations/AA-26001', query: { full: true } },
    });
    expect(connectionCalls[0]?.idempotencyKey).toMatch(new RegExp(`^${runId}:b:1:[0-9a-f]{16}$`));
  });

  it('refuses a connection the step was not granted, in the sandbox and in the engine', async () => {
    const { step } = await runCode({
      source: `export default async () => weir.fetch("con_bank", { path: "/accounts" })`,
      connectionIds: ['con_pms'],
    });
    expect(step).toMatchObject({ status: 'failed' });
    expect(step?.error).toContain('Connection con_bank is not allowed for this step.');
    expect(connectionCalls).toHaveLength(0);

    // A compromised sandbox replaying the token for another connection is refused by the engine.
    const token = executed.find((body) => body.capability)?.capability?.token ?? '';
    const forged = await fetch(callbackUrl.replace('host.docker.internal', '127.0.0.1'), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'con_bank', request: { path: '/accounts' } }),
    });
    expect(forged.status).toBe(403);
    expect(connectionCalls).toHaveLength(0);
  });

  it('refuses a token once its attempt has ended, even before it expires', async () => {
    const { run } = await runCode({
      source: `export default async () => (await weir.fetch("con_pms", { path: "/r/2" })).status`,
      connectionIds: ['con_pms'],
    });
    expect(run.status).toBe('completed');
    const token = executed.find((body) => body.capability)?.capability?.token ?? '';
    expect(keys.verify(token, clock.nowMs()).ok).toBe(true);
    const replay = await fetch(callbackUrl.replace('host.docker.internal', '127.0.0.1'), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'con_pms', request: { path: '/r/2' } }),
    });
    expect(replay.status).toBe(403);
    expect(((await replay.json()) as { detail: string }).detail).toBe(
      'This step attempt is no longer running.',
    );
    expect(connectionCalls).toHaveLength(1);
  });

  it('gives code the engine refusal and offers no weir.fetch without connections', async () => {
    const down = await runCode({
      source: `export default async () => weir.fetch("con_down", {})`,
      connectionIds: ['con_down'],
    });
    expect(down.step?.error).toContain('The PMS is not answering.');
    const none = await runCode({
      source: `export default async () => weir.fetch("con_pms", {})`,
    });
    expect(none.step?.error).toContain('this step has no connections');
  });

  it('propagates the trace from the step to the sandbox and back to the callback (D-62)', async () => {
    await runCode({
      source: `export default async () => (await weir.fetch("con_pms", { path: "/r/3" })).status`,
      connectionIds: ['con_pms'],
    });
    const spans = exporter.getFinishedSpans();
    const client = spans.find(
      (s) => s.name === 'sandbox.execute' && s.attributes['weir.sandbox.connections'] === 1,
    );
    const callback = spans.find(
      (s) => s.kind === SpanKind.SERVER && s.name === `POST ${CAPABILITY_CALLBACK_PATH}`,
    );
    expect(client?.kind).toBe(SpanKind.CLIENT);
    expect(client?.attributes).toMatchObject({
      'weir.sandbox.ok': true,
      'weir.sandbox.connections': 1,
    });
    expect(callback?.spanContext().traceId).toBe(client?.spanContext().traceId);
    // The sandbox exports nothing (D-62), so the callback's parent is the engine's client span.
    expect(callback?.parentSpanContext?.spanId).toBe(client?.spanContext().spanId);
  });
});
