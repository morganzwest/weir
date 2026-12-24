// Sandbox escape tests (T8.4, SEC-05, docs/security/threat-model.md §3): what hostile code step
// source tries in order to leave the isolate, hurt the host process or leak into the next step.
// execute.test.ts covers the basic limits; these are the adversarial cases from the threat model.
// Real isolated-vm isolates in-process; the container hardening is in server.int.test.ts.

import {
  type SandboxExecuteRequestInput,
  sandboxExecuteRequestSchema,
  sandboxExecuteResponseSchema,
} from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { executeStep } from './execute';

const input = { event: { id: 'evt_1', name: 'x.y', data: {} }, steps: {}, run: { id: 'run_1' } };

const run = async (source: string, extra: Partial<SandboxExecuteRequestInput> = {}) => {
  const result = await executeStep(sandboxExecuteRequestSchema.parse({ source, input, ...extra }));
  expect(sandboxExecuteResponseSchema.safeParse(result).success).toBe(true);
  return result;
};

const outcomeOf = (result: Awaited<ReturnType<typeof run>>): unknown =>
  result.ok ? result.value : result.error;

describe('sandbox escape: host objects', () => {
  it('cannot reach the host realm through the Weir callbacks', async () => {
    const result = await run(`
      export default async () => {
        const probes: Record<string, string> = {};
        const attempts: Record<string, () => unknown> = {
          logCtor: () => (console.log as any).constructor('return typeof process')(),
          uuidCtor: () => (crypto.randomUUID as any).constructor('return typeof require')(),
          // weir.fetch is async, so its constructor is AsyncFunction: still the isolate's own.
          fetchCtor: () => (weir.fetch as any).constructor('return typeof process')(),
          globalCtor: () => (globalThis as any).constructor.constructor('return typeof process')(),
          protoCtor: () => Object.getPrototypeOf(console.log).constructor('return typeof Buffer')(),
          evalGlobal: () => (0, eval)('typeof process + typeof require + typeof module'),
          caller: () => { try { return typeof (console.log as any).caller; } catch (e) { return 'threw'; } },
          args: () => { try { return typeof (console.log as any).arguments; } catch (e) { return 'threw'; } },
        };
        for (const [name, attempt] of Object.entries(attempts)) {
          try { probes[name] = String(await attempt()); } catch (error) { probes[name] = 'threw'; }
        }
        return probes;
      };
    `);
    expect(outcomeOf(result)).toEqual({
      logCtor: 'undefined',
      uuidCtor: 'undefined',
      fetchCtor: 'undefined',
      globalCtor: 'undefined',
      protoCtor: 'undefined',
      evalGlobal: 'undefinedundefinedundefined',
      caller: 'threw',
      args: 'threw',
    });
  });

  it('does not expose host file paths or host frames in stack traces', async () => {
    const result = await run(`
      export default () => {
        (Error as any).prepareStackTrace = (_e: unknown, frames: any[]) =>
          frames.map((f) => String(f.getFileName()) + ':' + typeof f.getThis()).join('|');
        const viaHook = String(new Error('x').stack);
        let viaCallback = '';
        try { console.log({ toJSON() { throw new Error('inside'); } }); } catch (e: any) { viaCallback = String(e.stack); }
        return { viaHook, viaCallback };
      };
    `);
    const text = JSON.stringify(outcomeOf(result));
    expect(text).not.toMatch(/node_modules|apps[\\/]sandbox|[A-Z]:\\\\|\/app\/|node:internal/);
  });

  it('cannot change the console, crypto or weir globals other steps rely on', async () => {
    const result = await run(`
      export default () => {
        const out: string[] = [];
        for (const name of ['console', 'crypto', 'weir']) {
          try { delete (globalThis as any)[name]; } catch { out.push(name + ':nodelete'); }
          try { Object.defineProperty(globalThis, name, { value: 1 }); } catch { out.push(name + ':noredefine'); }
          try { (globalThis as any)[name].extra = 1; } catch { out.push(name + ':frozen'); }
        }
        return { out, kinds: [typeof console.log, typeof crypto.randomUUID, typeof weir.fetch] };
      };
    `);
    expect(outcomeOf(result)).toMatchObject({ kinds: ['function', 'function', 'function'] });
    expect((outcomeOf(result) as { out: string[] }).out).toEqual(
      expect.arrayContaining(['console:noredefine', 'crypto:noredefine', 'weir:noredefine']),
    );
  });
});

describe('sandbox escape: prototype pollution', () => {
  it('keeps Object.prototype pollution inside one execution', async () => {
    const polluter = `
      export default () => {
        (Object.prototype as any).isAdmin = true;
        (Array.prototype as any).push = () => 0;
        (JSON as any).parse = () => ({ forged: true });
        return 'polluted';
      };
    `;
    expect(await run(polluter)).toMatchObject({ ok: true, value: 'polluted' });
    const after = await run(
      'export default () => ({ isAdmin: ({} as any).isAdmin ?? null, push: [1].push(2), parse: JSON.parse("[1]") });',
    );
    expect(after).toMatchObject({ ok: true, value: { isAdmin: null, push: 2, parse: [1] } });
    // The host process is not touched either.
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    expect([1].push(2)).toBe(2);
  });

  it('does not pollute the host with __proto__ keys in the input or the result', async () => {
    const hostile = JSON.parse(
      '{"__proto__":{"polluted":"input"},"constructor":{"prototype":{"polluted":"ctor"}}}',
    );
    const result = await executeStep(
      sandboxExecuteRequestSchema.parse({
        source: `
          export default (input: any) => {
            const seen = ({} as any).polluted ?? null;
            return JSON.parse('{"__proto__":{"polluted":"result"},"seen":' + JSON.stringify(seen) + '}');
          };
        `,
        input: { ...input, steps: { hostile } },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.ok && (result.value as { seen: unknown }).seen).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('serialises the result with built-ins captured before the step ran', async () => {
    const result = await run(`
      export default () => {
        (Object.prototype as any).toJSON = function () { return 'hijacked'; };
        (String.prototype as any).toString = () => 'hijacked';
        return { a: 1 };
      };
    `);
    // A toJSON on Object.prototype is legitimately honoured by JSON.stringify inside the isolate;
    // the point is that the host still gets valid JSON and the engine schema still holds.
    expect(result.ok).toBe(true);
  });
});

describe('sandbox escape: resource exhaustion', () => {
  it('stops a large ArrayBuffer allocation without harming the host', async () => {
    const result = await run(
      'export default () => { const bufs: ArrayBuffer[] = []; for (;;) bufs.push(new ArrayBuffer(16 * 1024 * 1024)); };',
      { memoryMb: 32 },
    );
    expect(result.ok).toBe(false);
    expect(['memory_limit', 'runtime_error']).toContain(!result.ok && result.error.code);
    // The host still runs steps afterwards.
    expect(await run('export default () => 1;')).toMatchObject({ ok: true, value: 1 });
  });

  it('stops a string doubling bomb', async () => {
    const result = await run('export default () => { let s = "x"; for (;;) s = s + s; };', {
      memoryMb: 32,
    });
    expect(result.ok).toBe(false);
    expect(['memory_limit', 'runtime_error']).toContain(!result.ok && result.error.code);
  });

  it('turns unbounded recursion into a runtime error', async () => {
    const result = await run(
      'export default () => { const f = (): number => f() + 1; return f(); };',
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'runtime_error', name: 'RangeError' },
    });
  });

  it('stops Atomics.wait blocking the isolate thread', async () => {
    const result = await run(
      'export default () => { const a = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(a, 0, 0); return "woke"; };',
      { timeoutMs: 300 },
    );
    expect(result.ok).toBe(false);
    expect(['timeout', 'runtime_error']).toContain(!result.ok && result.error.code);
  });

  it('stops an endless toJSON during result serialisation at the time limit', async () => {
    const result = await run('export default () => ({ toJSON() { for (;;) {} } });', {
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('stops a thrown value whose getters never return', async () => {
    const result = await run(
      `export default () => {
        const e = new Error('x');
        Object.defineProperty(e, 'name', { get() { for (;;) {} } });
        throw e;
      };`,
      { timeoutMs: 300 },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('stops a microtask flood at the time limit', async () => {
    const result = await run(
      'export default () => new Promise(() => { const spin = (): Promise<void> => Promise.resolve().then(spin); spin(); });',
      { timeoutMs: 300 },
    );
    expect(result.ok).toBe(false);
    expect(['timeout', 'memory_limit']).toContain(!result.ok && result.error.code);
  });

  it('caps console flooding so logs cannot exhaust the host', async () => {
    const result = await run(
      'export default () => { const big = "x".repeat(1_000_000); for (let i = 0; i < 5000; i++) console.log(big); return 1; };',
    );
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.logs).length).toBeLessThan(2_000_000);
  });
});

describe('sandbox escape: capability callback', () => {
  it('cannot call back to the engine without a capability', async () => {
    const result = await run(`
      export default async () => {
        try { await weir.fetch('con_x', { path: '/', method: 'GET' }); return 'called'; }
        catch (error: any) { return error.name; }
      };
    `);
    expect(result.ok).toBe(true);
    expect(outcomeOf(result)).not.toBe('called');
  });

  it('copies callback arguments so getters and proxies cannot run on the host', async () => {
    let hostTouched = false;
    const result = await executeStep(
      sandboxExecuteRequestSchema.parse({
        source: `
          export default async () => {
            const trap = new Proxy({}, { get() { for (;;) {} } });
            try { await weir.fetch(trap as any, trap as any); } catch (error: any) { return error.name; }
            return 'no error';
          };
        `,
        input,
        timeoutMs: 500,
      }),
      {
        fetchImpl: async () => {
          hostTouched = true;
          return new Response('{}');
        },
      },
    );
    expect(hostTouched).toBe(false);
    expect(sandboxExecuteResponseSchema.safeParse(result).success).toBe(true);
  });
});
