// Real isolated-vm isolates in-process (no Docker): the behaviour SPEC §7.5 and SEC-05 require.
// server.int.test.ts repeats the acceptance cases against the built container.

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SANDBOX_LOG_MAX_ENTRIES,
  SANDBOX_RESULT_MAX_BYTES,
  type SandboxExecuteRequestInput,
  sandboxExecuteRequestSchema,
  sandboxExecuteResponseSchema,
} from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeStep } from './execute';

const input = {
  event: { id: 'evt_1', name: 'guest.checkin.requested', data: { nights: 3 } },
  steps: { 'Look up reservation': { status: 'confirmed' } },
  run: { id: 'run_1', correlationId: 'cor_1' },
};

const run = async (source: string, extra: Partial<SandboxExecuteRequestInput> = {}) => {
  const result = await executeStep(sandboxExecuteRequestSchema.parse({ source, input, ...extra }));
  // Every result must match the protocol the engine parses.
  expect(sandboxExecuteResponseSchema.safeParse(result).success).toBe(true);
  return result;
};

describe('executeStep: results', () => {
  it('runs TypeScript and returns the value with logs and duration', async () => {
    const result = await run(`
      type Input = { event: { data: { nights: number } }; steps: Record<string, { status: string }> };
      export default async ({ event, steps }: Input) => {
        console.log('nights', event.data.nights, { a: 1 });
        console.warn('careful');
        return { nights: event.data.nights * 2, status: steps['Look up reservation'].status };
      };
    `);
    expect(result).toMatchObject({
      ok: true,
      value: { nights: 6, status: 'confirmed' },
      logs: [
        { level: 'info', message: 'nights 3 {"a":1}' },
        { level: 'warn', message: 'careful' },
      ],
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('serialises with the original JSON.stringify even if code replaces it', async () => {
    const result = await run(
      'export default () => { JSON.stringify = () => "not json" as any; return { a: 1 }; };',
    );
    expect(result).toMatchObject({ ok: true, value: { a: 1 } });
  });

  it('accepts a synchronous default export and returns null for undefined', async () => {
    expect(await run('export default () => 42;')).toMatchObject({ ok: true, value: 42 });
    expect(await run('export default () => {};')).toMatchObject({ ok: true, value: null });
  });

  it('gives each execution a fresh isolate', async () => {
    const source =
      'export default () => { const g = globalThis as any; g.count = (g.count ?? 0) + 1; return g.count; };';
    expect(await run(source)).toMatchObject({ value: 1 });
    expect(await run(source)).toMatchObject({ value: 1 });
  });

  it('exposes crypto.randomUUID', async () => {
    const result = await run('export default () => crypto.randomUUID();');
    expect(result.ok && result.value).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reports compile errors', async () => {
    expect(await run('export default () => { const x: = 1 }')).toMatchObject({
      ok: false,
      error: { code: 'compile_error', message: expect.stringMatching(/^step\.ts:1:/) },
    });
  });

  it('reports a missing default export', async () => {
    expect(await run('export const x = 1;')).toMatchObject({
      ok: false,
      error: { code: 'invalid_source' },
    });
  });

  it('reports errors the code throws with their name and message, and keeps the logs', async () => {
    const result = await run(
      'export default () => { console.error("about to fail"); throw new RangeError("Too many nights"); };',
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'runtime_error', name: 'RangeError', message: 'Too many nights' },
      logs: [{ level: 'error', message: 'about to fail' }],
    });
    expect(await run('export default async () => { throw "plain"; };')).toMatchObject({
      error: { code: 'runtime_error', name: 'Error', message: 'plain' },
    });
  });

  it('refuses values that are not JSON-serialisable', async () => {
    for (const value of [
      '10n',
      '() => 1',
      '{ f() {} }.f',
      'Symbol("x")',
      '(() => { const a: any = {}; a.self = a; return a; })()',
    ]) {
      expect(await run(`export default () => (${value});`), value).toMatchObject({
        ok: false,
        error: { code: 'invalid_result' },
      });
    }
  });

  it('accepts a value of exactly 256 KB and refuses one byte more (SPEC §7.5)', async () => {
    // JSON of a string is the string plus two quotes.
    const exact = SANDBOX_RESULT_MAX_BYTES - 2;
    expect(await run(`export default () => 'x'.repeat(${exact});`)).toMatchObject({ ok: true });
    expect(await run(`export default () => 'x'.repeat(${exact + 1});`)).toMatchObject({
      ok: false,
      error: { code: 'result_too_large' },
    });
  });

  it('counts UTF-8 bytes, not characters, for the size limit', async () => {
    // '£' is one UTF-16 unit but two UTF-8 bytes.
    const count = SANDBOX_RESULT_MAX_BYTES / 2;
    expect(await run(`export default () => '£'.repeat(${count});`)).toMatchObject({
      ok: false,
      error: { code: 'result_too_large' },
    });
  });

  it('keeps the first log lines and says how many were dropped', async () => {
    const result = await run(
      `export default () => { for (let i = 0; i < ${SANDBOX_LOG_MAX_ENTRIES + 5}; i++) console.log(i); };`,
    );
    expect(result.logs).toHaveLength(SANDBOX_LOG_MAX_ENTRIES + 1);
    expect(result.logs.at(-1)).toMatchObject({
      level: 'warn',
      message: expect.stringMatching(/^5 more log lines were dropped/),
    });
  });

  it('shortens very long log lines', async () => {
    const result = await run('export default () => { console.log("y".repeat(10000)); };');
    expect(result.logs[0]?.message.length).toBeLessThanOrEqual(2_001);
  });
});

describe('executeStep: limits and isolation (SEC-05)', () => {
  it('stops an infinite loop at the time limit', async () => {
    const result = await run('export default () => { while (true) {} };', { timeoutMs: 300 });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'timeout',
        message: 'The code ran for longer than 0.3 seconds and was stopped.',
      },
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(290);
    expect(result.durationMs).toBeLessThan(2_000);
  });

  it('stops an infinite loop after an await', async () => {
    const result = await run('export default async () => { await null; for (;;) {} };', {
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('stops a promise that never settles', async () => {
    const result = await run('export default () => new Promise(() => {});', { timeoutMs: 300 });
    expect(result).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('kills a memory bomb', async () => {
    const result = await run(
      'export default () => { const hog: number[][] = []; for (;;) hog.push(new Array(100000).fill(1)); };',
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'memory_limit',
        message: 'The code used more than 32 MB of memory and was stopped.',
      },
    });
  });

  // Each step keeps 16 buffers of 8 MB.
  it.each([
    ['ArrayBuffer', 'new ArrayBuffer(8 * MB)'],
    ['SharedArrayBuffer', 'new SharedArrayBuffer(8 * MB)'],
    ['typed array', 'new Float64Array(MB)'],
    ['slice', 'new ArrayBuffer(8 * MB).slice(0)'],
    ['transfer to a larger size', 'new ArrayBuffer(8).transfer(8 * MB)'],
    ['resizable ArrayBuffer', 'new ArrayBuffer(8 * MB, { maxByteLength: 8 * MB })'],
    ['resized ArrayBuffer', 'resized(new ArrayBuffer(8, { maxByteLength: 8 * MB }))'],
    ['growable SharedArrayBuffer', 'grown(new SharedArrayBuffer(8, { maxByteLength: 8 * MB }))'],
    ['transferred resizable', 'new ArrayBuffer(8 * MB, { maxByteLength: 8 * MB }).transfer()'],
    [
      'fixed copy of a resizable',
      'new ArrayBuffer(8 * MB, { maxByteLength: 8 * MB }).transferToFixedLength()',
    ],
    ['subclass', 'new Sub(8 * MB, { maxByteLength: 8 * MB })'],
    [
      'constructor of an existing buffer',
      'new (new Uint8Array(8).buffer.constructor)(8 * MB, { maxByteLength: 8 * MB })',
    ],
  ])('counts buffers towards the memory limit: %s', async (_kind, create) => {
    const result = await run(
      `
        const MB = 1024 * 1024;
        class Sub extends ArrayBuffer {}
        const resized = (buffer: any) => { buffer.resize(8 * MB); return buffer; };
        const grown = (buffer: any) => { buffer.grow(8 * MB); return buffer; };
        export default () => {
          const kept: unknown[] = [];
          for (let i = 0; i < 16; i++) kept.push(${create});
          return kept.length;
        };
      `,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'memory_limit',
        message: 'The code used more than 32 MB of memory and was stopped.',
      },
    });
  });

  it('counts small resizable buffers in blocks of 64 KB', async () => {
    const result = await run(
      `export default () => {
        const kept: unknown[] = [];
        for (let i = 0; i < 1000; i++) kept.push(new ArrayBuffer(1, { maxByteLength: 1 }));
        return kept.length;
      };`,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'memory_limit' } });
  });

  it('counts buffers the same after the step changes built-ins', async () => {
    const result = await run(
      `export default () => {
        let calls = 0;
        const replaced = () => { calls += 1; };
        const names = ['get', 'apply', 'construct', 'has'];
        for (const name of names) (Object.prototype as any)[name] = replaced;
        WeakMap.prototype.get = WeakMap.prototype.set = replaced as any;
        Reflect.apply = Reflect.construct = Math.ceil = replaced as any;
        const kept: unknown[] = [];
        let refused = '';
        try {
          for (let i = 0; i < 16; i++) {
            kept.push(new ArrayBuffer(8, { maxByteLength: 8 * 1024 * 1024 }).transfer());
          }
        } catch (error: any) {
          refused = error.name;
        }
        for (const name of names) delete (Object.prototype as any)[name];
        return { calls, refused, fits: kept.length <= 4 };
      };`,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({
      ok: true,
      value: { calls: 0, refused: 'RangeError', fits: true },
    });
  });

  it('frees the memory of buffers the step no longer uses', async () => {
    const result = await run(
      `export default () => {
        for (let i = 0; i < 20; i++) {
          new ArrayBuffer(8, { maxByteLength: 8 * 1024 * 1024 }).resize(8 * 1024 * 1024);
        }
        return 'done';
      };`,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({ ok: true, value: 'done' });
  });

  it('keeps the standard behaviour of buffers', async () => {
    const result = await run(`
      export default () => {
        const resizable = new ArrayBuffer(8, { maxByteLength: 64 });
        resizable.resize(32);
        new Uint8Array(resizable)[31] = 7;
        const moved = resizable.transfer();
        const growable = new SharedArrayBuffer(4, { maxByteLength: 8 });
        growable.grow(8);
        class Sub extends ArrayBuffer { kind() { return 'sub'; } }
        const errorOf = (make: () => unknown) => {
          try { make(); return 'none'; } catch (error: any) { return error.name; }
        };
        return {
          moved: [moved.resizable, moved.byteLength, moved.maxByteLength, new Uint8Array(moved)[31]],
          detached: resizable.detached,
          growable: [growable.growable, growable.byteLength],
          fixed: [new ArrayBuffer(5).resizable, new ArrayBuffer(5, {}).byteLength],
          identity: [
            moved instanceof ArrayBuffer,
            moved.constructor === ArrayBuffer,
            new Uint8Array(2).buffer.constructor === ArrayBuffer,
            growable instanceof SharedArrayBuffer,
            ArrayBuffer.name,
          ],
          sub: new Sub(4).kind(),
          errors: [
            errorOf(() => (ArrayBuffer as any)(8)),
            errorOf(() => new ArrayBuffer(8, { maxByteLength: 4 })),
          ],
        };
      };
    `);
    expect(result).toMatchObject({
      ok: true,
      value: {
        moved: [true, 32, 64, 7],
        detached: true,
        growable: [true, 8],
        fixed: [false, 5],
        identity: [true, true, true, true, 'ArrayBuffer'],
        sub: 'sub',
        errors: ['TypeError', 'RangeError'],
      },
    });
  });

  it.each([
    ['DateTimeFormat', "new Intl.DateTimeFormat('en-GB', { dateStyle: 'full' })"],
    ['DateTimeFormat without new', "Intl.DateTimeFormat('en-GB')"],
    ['its constructor property', "new (Intl.DateTimeFormat.prototype.constructor)('en-GB')"],
    ['its format function', "new Intl.DateTimeFormat('en-GB').format"],
    ['NumberFormat', "new Intl.NumberFormat('en-GB')"],
    ['Collator', "new Intl.Collator('en-GB')"],
    ['PluralRules', "new Intl.PluralRules('en-GB')"],
    ['RelativeTimeFormat', "new Intl.RelativeTimeFormat('en-GB')"],
    ['ListFormat', "new Intl.ListFormat('en-GB')"],
    ['DisplayNames', "new Intl.DisplayNames('en-GB', { type: 'region' })"],
    ['DurationFormat', "new Intl.DurationFormat('en-GB')"],
    ['Segmenter', "new Intl.Segmenter('en-GB')"],
    ['Segments', 'segmenter.segment(text)'],
    ['Segments iterator', 'segments[Symbol.iterator]()'],
    ['Locale', "new Intl.Locale('en-GB')"],
    ['Locale.maximize', 'locale.maximize()'],
  ])('counts Intl objects towards the memory limit: %s', async (_kind, create) => {
    const result = await run(
      `
        const text = 'word '.repeat(1000);
        const segmenter = new Intl.Segmenter('en-GB');
        const segments = segmenter.segment(text);
        const locale = new Intl.Locale('en-GB');
        export default () => {
          const kept: unknown[] = [];
          for (let i = 0; i < 9000; i++) kept.push(${create});
          return kept.length;
        };
      `,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'memory_limit' } });
  });

  it('counts the text of a list while Intl.ListFormat joins it', async () => {
    const result = await run(
      `export default () => {
        const list = new Array(40).fill('x'.repeat(1024 * 1024));
        return new Intl.ListFormat('en-GB').format(list).length;
      };`,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'memory_limit' } });
  });

  it('formats dates, numbers and text in a long loop', async () => {
    const result = await run(
      `export default () => {
        for (let i = 0; i < 1000; i++) {
          new Intl.DateTimeFormat('en-GB').format(0);
          new Intl.NumberFormat('en-GB').format(i);
          new Date(0).toLocaleDateString('en-GB');
          i.toLocaleString('en-GB');
          'a'.localeCompare('b', 'en-GB');
        }
        const list = new Intl.ListFormat('en-GB');
        const segments = new Intl.Segmenter('en-GB', { granularity: 'word' }).segment('two words');
        const errorOf = (make: () => unknown) => {
          try { make(); return 'none'; } catch (error: any) { return error.name; }
        };
        return {
          date: new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC' }).format(0),
          number: Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(1234.5),
          list: [list.format(['a', 'b', 'c']), list.format(new Set(['a', 'b'])), list.format()],
          parts: list.formatToParts(['a', 'b']).length,
          words: Array.from(segments, (part) => part.segment),
          locale: new Intl.Locale('en').maximize().toString(),
          identity: [
            new Intl.DateTimeFormat() instanceof Intl.DateTimeFormat,
            new Intl.DateTimeFormat().constructor === Intl.DateTimeFormat,
            Intl.DateTimeFormat.name,
            Intl.Segmenter.prototype.segment.name,
          ],
          errors: [
            errorOf(() => list.format(['a', 1] as any)),
            errorOf(() => (Intl as any).ListFormat('en-GB')),
            errorOf(() => new Intl.NumberFormat('en-GB', { style: 'currency' })),
          ],
        };
      };`,
      { memoryMb: 32 },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        date: '01/01/1970',
        number: '£1,234.50',
        list: ['a, b and c', 'a and b', ''],
        parts: 3,
        words: ['two', ' ', 'words'],
        locale: 'en-Latn-US',
        identity: [true, true, 'DateTimeFormat', 'segment'],
        errors: ['TypeError', 'TypeError', 'TypeError'],
      },
    });
  });

  it('keeps log lines and errors short after the step changes built-ins', async () => {
    const result = await run(`
      export default () => {
        const long = 'x'.repeat(100_000);
        String.prototype.slice = () => long;
        Array.prototype.join = () => long;
        (globalThis as any).String = () => long;
        (Object.prototype as any).then = (resolve: (value: unknown) => void) => resolve(long);
        console.log('a', 'b');
        const error = new Error(long);
        error.name = long;
        throw error;
      };
    `);
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0]?.message).toBe(`${'x'.repeat(2_000)}…`);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'runtime_error', name: 'x'.repeat(100), message: 'x'.repeat(2_000) },
    });
  });

  it('has no require, process, network, timers or WebAssembly', async () => {
    const result = await run(`
      export default () => ({
        require: typeof require,
        process: typeof process,
        fetch: typeof fetch,
        XMLHttpRequest: typeof XMLHttpRequest,
        WebSocket: typeof WebSocket,
        setTimeout: typeof setTimeout,
        WebAssembly: typeof WebAssembly,
        Buffer: typeof Buffer,
        globalKeys: Object.getOwnPropertyNames(globalThis).filter((k) => /^[a-z]/.test(k)).sort(),
      });
    `);
    expect(result).toMatchObject({
      ok: true,
      value: {
        require: 'undefined',
        process: 'undefined',
        fetch: 'undefined',
        XMLHttpRequest: 'undefined',
        WebSocket: 'undefined',
        setTimeout: 'undefined',
        WebAssembly: 'undefined',
        Buffer: 'undefined',
      },
    });
    const keys = (result.ok ? (result.value as { globalKeys: string[] }).globalKeys : []).filter(
      (key) =>
        ![
          'decodeURI',
          'decodeURIComponent',
          'encodeURI',
          'encodeURIComponent',
          'escape',
          'eval',
          'globalThis',
          'isFinite',
          'isNaN',
          'parseFloat',
          'parseInt',
          'undefined',
          'unescape',
        ].includes(key),
    );
    // Only the three Weir globals on top of the JavaScript built-ins.
    expect(keys).toEqual(['console', 'crypto', 'weir']);
  });

  it('fails an import because require does not exist', async () => {
    expect(
      await run(
        'import fs from "node:fs";\nexport default () => fs.readFileSync("/etc/passwd", "utf8");',
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'runtime_error', name: 'ReferenceError', message: 'require is not defined' },
    });
  });

  it('fails a dynamic import', async () => {
    const result = await run(
      'export default async () => { const m = await import("node:net"); return typeof m; };',
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'runtime_error' } });
  });

  it('cannot reach the host through the constructor chain', async () => {
    const result = await run(`
      export default () => {
        const F = (() => {}).constructor;
        const g = F('return this')();
        return [typeof g.process, typeof g.require];
      };
    `);
    expect(result).toMatchObject({ ok: true, value: ['undefined', 'undefined'] });
  });

  it('keeps console, crypto and weir read-only', async () => {
    const result = await run(`
      export default () => {
        try { (globalThis as any).console = null; } catch {}
        try { (console as any).log = null; } catch {}
        return typeof console.log;
      };
    `);
    expect(result).toMatchObject({ ok: true, value: 'function' });
  });
});

describe('executeStep: weir.fetch', () => {
  let server: Server;
  let callbackUrl: string;
  const seen: { auth: string | undefined; body: unknown; traceparent: string | undefined }[] = [];
  let reply: (req: IncomingMessage) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { status: 200, headers: { 'content-type': 'application/json' }, body: { id: 42 } },
  });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          auth: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          traceparent: req.headers.traceparent as string | undefined,
        });
        const { status, body } = reply(req);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    callbackUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sandbox/fetch`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const capability = () => ({
    callbackUrl,
    token: 'cap_token_0123456789',
    connectionIds: ['con_pms'],
  });

  it('calls back to the engine with the capability token and returns the answer', async () => {
    seen.length = 0;
    const result = await executeStep(
      sandboxExecuteRequestSchema.parse({
        source: `export default async () => {
          const res = await weir.fetch('con_pms', { method: 'POST', path: '/v1/reservations', body: { nights: 2 } });
          return { status: res.status, id: res.body.id };
        };`,
        input,
        capability: capability(),
      }),
      {
        callbackHeaders: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      },
    );
    expect(result).toMatchObject({ ok: true, value: { status: 200, id: 42 } });
    expect(seen).toEqual([
      {
        auth: 'Bearer cap_token_0123456789',
        body: {
          connectionId: 'con_pms',
          request: { method: 'POST', path: '/v1/reservations', body: { nights: 2 } },
        },
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      },
    ]);
  });

  it('lists simulated calls in the result, and nothing when there are none (ADR 0009)', async () => {
    const before = reply;
    const source =
      "export default async () => (await weir.fetch('con_pms', { method: 'DELETE', path: '/r/1' })).simulated === true;";
    expect(await run(source, { capability: capability() })).not.toHaveProperty('simulated');
    reply = () => ({
      status: 200,
      body: { status: 200, headers: {}, body: {}, simulated: true },
    });
    try {
      expect(await run(source, { capability: capability() })).toMatchObject({
        ok: true,
        value: true,
        simulated: [{ connectionId: 'con_pms', method: 'DELETE', path: '/r/1', headers: [] }],
      });
    } finally {
      reply = before;
    }
  });

  it('refuses connections outside the capability without calling back', async () => {
    seen.length = 0;
    const result = await run('export default () => weir.fetch("con_bank", { path: "/" });', {
      capability: capability(),
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'runtime_error',
        name: 'WeirFetchError',
        message: expect.stringMatching(/con_bank is not allowed/),
      },
    });
    expect(seen).toHaveLength(0);
  });

  it('refuses absolute URLs so credentials never go to another host', async () => {
    seen.length = 0;
    const result = await run(
      'export default () => weir.fetch("con_pms", { path: "https://evil.example/" });',
      {
        capability: capability(),
      },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/^Invalid weir\.fetch request\. path:/) },
    });
    expect(seen).toHaveLength(0);
  });

  it('refuses requests over 1 MB and more than 20 calls without calling back', async () => {
    let sent = 0;
    const result = await executeStep(
      sandboxExecuteRequestSchema.parse({
        source: `
          export default async () => {
            const call = (body: string) =>
              weir.fetch('con_pms', { method: 'POST', path: '/', body }).then(
                () => 'sent',
                (error: any) => error.name + ': ' + error.message,
              );
            const large = await call('x'.repeat(1024 * 1024));
            const small: string[] = [];
            for (let i = 0; i < 21; i++) small.push(await call('x'));
            return { large, sent: small.filter((answer) => answer === 'sent').length, last: small[20] };
          };
        `,
        input,
        capability: {
          callbackUrl: 'http://127.0.0.1:9/v1/capability/fetch',
          token: 'x'.repeat(32),
          connectionIds: ['con_pms'],
        },
      }),
      {
        fetchImpl: async () => {
          sent += 1;
          return Response.json({ status: 200, headers: {}, body: null });
        },
      },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        large: 'WeirFetchError: weir.fetch was refused: The request is larger than 1 MB.',
        sent: 20,
        last: 'WeirFetchError: weir.fetch can be called at most 20 times per step.',
      },
    });
    expect(sent).toBe(20);
  });

  it('is unavailable when the step has no connections', async () => {
    expect(await run('export default () => weir.fetch("con_pms", {});')).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/^weir\.fetch is not available/) },
    });
  });

  it('passes on the engine refusing the call', async () => {
    reply = () => ({
      status: 403,
      body: {
        type: 'urn:weir:problem:forbidden',
        title: 'Forbidden',
        status: 403,
        detail: 'The capability has expired.',
        code: 'forbidden',
      },
    });
    const result = await run('export default () => weir.fetch("con_pms", {});', {
      capability: capability(),
    });
    expect(result).toMatchObject({
      ok: false,
      error: { message: 'weir.fetch was refused: The capability has expired.' },
    });
  });

  it('counts a slow callback against the time limit', async () => {
    reply = () => ({ status: 200, body: {} });
    const slow = createServer(() => {
      // Never answers.
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`;
    try {
      const result = await run('export default () => weir.fetch("con_pms", {});', {
        timeoutMs: 300,
        capability: { ...capability(), callbackUrl: url },
      });
      expect(result).toMatchObject({ ok: false, error: { code: 'timeout' } });
    } finally {
      slow.closeAllConnections();
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
  });
});
