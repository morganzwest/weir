// T2.6 acceptance against the real container (SPEC §7.5, SEC-05, BUILD_PLAN T2.6):
// infinite loop times out, memory bomb is killed, require, process and network are unavailable,
// oversized results are refused, and the capability callback reaches the engine.
//
// Topology, as in production (infra/compose/docker-compose.yml):
//
//   test (host) --published port--> engine stub --internal network--> sandbox
//                                        ^------- capability callback ---'
//
// The sandbox is attached only to a Docker network created with `--internal` (no gateway), runs
// read-only, non-root, with every capability dropped. The engine stub is the same image's Node
// running a tiny relay; it is also on the default bridge so the test can reach it.
//
// The image is `WEIR_TEST_SANDBOX_IMAGE` when set (for example built by CI), otherwise
// apps/sandbox/Dockerfile built once here (layer cache makes rebuilds quick).

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  SANDBOX_RESULT_MAX_BYTES,
  type SandboxExecuteResponse,
  sandboxExecuteResponseSchema,
} from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (
    await run('docker', args, {
      env: { ...process.env, DOCKER_BUILDKIT: '1' },
      maxBuffer: 32 * 1024 * 1024,
    })
  ).stdout.trim();

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const dockerfile = fileURLToPath(new URL('../Dockerfile', import.meta.url));
const suffix = randomBytes(4).toString('hex');
const network = `weir-sbx-test-${suffix}`;
const sandboxName = `weir-sbx-${suffix}`;
const stubName = `weir-sbx-engine-${suffix}`;
const secret = randomBytes(24).toString('hex');
const token = `cap_${randomBytes(12).toString('hex')}`;

// Relay plus capability callback endpoint. Plain JS for the image's Node (no shell, no npm).
const STUB = `
const http = require('node:http');
const seen = [];
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks);
    if (req.url === '/cb') {
      seen.push({ auth: req.headers.authorization, traceparent: req.headers.traceparent || null, body: JSON.parse(body.toString()) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 200, headers: { 'content-type': 'application/json' }, body: { room: '4B' } }));
      return;
    }
    if (req.url === '/seen') { res.end(JSON.stringify(seen)); return; }
    try {
      const headers = {};
      for (const name of ['authorization', 'content-type', 'traceparent']) if (req.headers[name]) headers[name] = req.headers[name];
      const r = await fetch('http://sandbox:8080' + req.url, { method: req.method, headers, body: req.method === 'POST' ? body : undefined });
      const out = {};
      for (const name of ['content-type', 'retry-after', 'www-authenticate']) if (r.headers.get(name)) out[name] = r.headers.get(name);
      res.writeHead(r.status, out);
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      res.writeHead(599); res.end(String(e));
    }
  });
}).listen(8081, '0.0.0.0');
`;

let base = '';

async function imageUnderTest(): Promise<string> {
  const preset = process.env.WEIR_TEST_SANDBOX_IMAGE;
  if (preset) return preset;
  const tag = 'weir-sandbox:test';
  await docker('build', '--quiet', '--file', dockerfile, '--tag', tag, repoRoot);
  return tag;
}

beforeAll(async () => {
  const image = await imageUnderTest();
  await docker('network', 'create', '--internal', network);
  // Same hardening as production (infra/compose/docker-compose.yml `sandbox`).
  await docker(
    'run',
    '--detach',
    '--name',
    sandboxName,
    '--network',
    network,
    '--network-alias',
    'sandbox',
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
    `SANDBOX_SECRET=${secret}`,
    '--env',
    'OTEL_SDK_DISABLED=true',
    '--env',
    'LOG_LEVEL=warn',
    image,
  );
  await docker(
    'run',
    '--detach',
    '--name',
    stubName,
    '--publish',
    '127.0.0.1::8081',
    image,
    '-e',
    STUB,
  );
  await docker('network', 'connect', '--alias', 'engine', network, stubName);
  const mapped = await docker('port', stubName, '8081/tcp');
  base = `http://${mapped.split('\n')[0]?.trim()}`;

  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // stub or sandbox not up yet
    }
    if (Date.now() > deadline)
      throw new Error(`sandbox did not become healthy\n${await docker('logs', sandboxName)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
});

afterAll(async () => {
  await docker('rm', '--force', sandboxName, stubName).catch(() => '');
  await docker('network', 'rm', network).catch(() => '');
});

const input = { event: { id: 'evt_1', data: { nights: 3 } }, steps: {}, run: { id: 'run_1' } };

async function execute(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/execute`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ input, ...body }),
  });
  return response;
}

async function result(
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<SandboxExecuteResponse> {
  const response = await execute(body, headers);
  expect(response.status).toBe(200);
  return sandboxExecuteResponseSchema.parse(await response.json());
}

/** Runs Node inside the sandbox container itself (not in an isolate) and returns its output. */
const inSandbox = (script: string) => docker('exec', sandboxName, '/nodejs/bin/node', '-e', script);

describe('sandbox container (T2.6)', () => {
  it('runs TypeScript and returns value, logs and duration', async () => {
    const res = await result({
      source:
        'export default async ({ event }: { event: { data: { nights: number } } }) => { console.log("nights", event.data.nights); return { total: event.data.nights * 2 }; };',
    });
    expect(res).toMatchObject({
      ok: true,
      value: { total: 6 },
      logs: [{ level: 'info', message: 'nights 3' }],
    });
  });

  it('times out an infinite loop at the 10 second limit', async () => {
    const res = await result({ source: 'export default () => { while (true) {} };' });
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'timeout',
        message: 'The code ran for longer than 10 seconds and was stopped.',
      },
    });
    expect(res.durationMs).toBeGreaterThanOrEqual(9_900);
    expect(res.durationMs).toBeLessThan(12_000);
  });

  it('kills a memory bomb at 128 MB and keeps serving', async () => {
    const res = await result({
      source:
        'export default () => { const hog: string[][] = []; for (;;) hog.push(new Array(1e5).fill("x")); };',
    });
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'memory_limit',
        message: 'The code used more than 128 MB of memory and was stopped.',
      },
    });
    expect(await result({ source: 'export default () => "still here";' })).toMatchObject({
      ok: true,
      value: 'still here',
    });
  });

  it('has no require, process or network inside the isolate', async () => {
    const res = await result({
      source: `export default () => ({
        require: typeof require, process: typeof process, fetch: typeof fetch,
        XMLHttpRequest: typeof XMLHttpRequest, WebSocket: typeof WebSocket, setTimeout: typeof setTimeout,
      });`,
    });
    expect(res).toMatchObject({
      ok: true,
      value: {
        require: 'undefined',
        process: 'undefined',
        fetch: 'undefined',
        XMLHttpRequest: 'undefined',
        WebSocket: 'undefined',
        setTimeout: 'undefined',
      },
    });
    expect(
      await result({
        source: 'import net from "node:net";\nexport default () => net.connect(80, "1.1.1.1");',
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'runtime_error', name: 'ReferenceError', message: 'require is not defined' },
    });
    expect(
      await result({
        source: 'export default async () => (await import("node:http")).get("http://1.1.1.1");',
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'runtime_error' },
    });
  });

  it('refuses a result over 256 KB', async () => {
    const res = await result({
      source: `export default () => ({ blob: "x".repeat(${SANDBOX_RESULT_MAX_BYTES}) });`,
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'result_too_large' } });
  });

  it('calls back to the engine for weir.fetch with the capability token', async () => {
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const res = await result(
      {
        source:
          'export default async () => (await weir.fetch("con_pms", { path: "/rooms/4B" })).body;',
        capability: { callbackUrl: 'http://engine:8081/cb', token, connectionIds: ['con_pms'] },
      },
      { traceparent },
    );
    expect(res).toMatchObject({ ok: true, value: { room: '4B' } });
    const seen = (await (await fetch(`${base}/seen`)).json()) as {
      auth: string;
      traceparent: string | null;
      body: unknown;
    }[];
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      auth: `Bearer ${token}`,
      body: { connectionId: 'con_pms', request: { method: 'GET', path: '/rooms/4B' } },
    });
    // The trace continues from the engine's request into the callback (SDK off in the container, D-62).
    expect(seen[0]?.traceparent).toBe(traceparent);
  });

  it('refuses requests without the shared secret', async () => {
    const response = await execute(
      { source: 'export default () => 1;' },
      { authorization: 'Bearer nope' },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'unauthorized' });
  });

  it('refuses limits above the SPEC maximums', async () => {
    const response = await execute({
      source: 'export default () => 1;',
      timeoutMs: 30_000,
      memoryMb: 512,
    });
    expect(response.status).toBe(400);
  });
});

describe('sandbox container hardening (SEC-05)', () => {
  it('cannot reach the internet from the container', async () => {
    const out = await inSandbox(
      "fetch('http://1.1.1.1', { signal: AbortSignal.timeout(3000) }).then(() => console.log('reached'), (e) => console.log('blocked', e.cause?.code ?? e.name))",
    );
    expect(out).toMatch(/^blocked/);
  });

  it('runs as a non-root user on a read-only file system', async () => {
    const out = await inSandbox(
      "let w = 'writable'; try { require('node:fs').writeFileSync('/app/x', '1'); } catch (e) { w = e.code; } console.log(process.getuid(), w)",
    );
    expect(out).toBe('10001 EROFS');
  });

  it('has every capability dropped', async () => {
    const out = await inSandbox(
      "console.log(require('node:fs').readFileSync('/proc/self/status', 'utf8').split('\\n').find((l) => l.startsWith('CapEff')))",
    );
    expect(out).toMatch(/^CapEff:\s+0+$/);
  });
});
