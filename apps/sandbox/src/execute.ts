// Runs one code step (SPEC §7.5, SEC-05): esbuild transform, then a fresh isolated-vm isolate with
// the requested memory limit and time limit. The isolate's global scope holds only the JavaScript
// built-ins plus `console` (captured), `crypto.randomUUID` and `weir.fetch` (the capability
// callback). There is no `require`, `process`, `fetch`, timers, file system or network. The value
// is serialised to JSON inside the isolate and checked against the 256 KB limit before it leaves.
//
// The isolate is disposed after every execution, so nothing survives from one step to the next.

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  SANDBOX_LOG_LEVELS,
  SANDBOX_LOG_MAX_ENTRIES,
  SANDBOX_LOG_MESSAGE_MAX_CHARS,
  SANDBOX_RESULT_MAX_BYTES,
  type SandboxErrorBody,
  type SandboxExecuteRequest,
  type SandboxExecuteResponse,
  type SandboxLog,
  type SandboxLogLevel,
  type SandboxSimulatedRequest,
} from '@weir/schemas';
import ivm from 'isolated-vm';
import { createFetchBridge, type FetchBridge } from './callback';
import { compileStep, STEP_FILENAME } from './compile';

export type ExecuteDeps = {
  /** Headers forwarded on capability callbacks, such as `traceparent`. */
  callbackHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** V8 lost control of an isolate: log it and stop the process (isolated-vm docs). */
  onCatastrophicError?: (message: string) => void;
};

/** Extra wall-clock time after the isolate's own timeout before the isolate is disposed. */
const WALL_CLOCK_GRACE_MS = 250;

// Runs inside the isolate once, before the step's code. `$0..$3` are the host callbacks and the
// log message limit. Everything it defines is non-writable and non-configurable.
const BOOTSTRAP = `
'use strict';
const hostLog = $0;
const hostUuid = $1;
const hostFetch = $2;
const maxChars = $3;
const format = (value) => {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.name + ': ' + value.message;
  try {
    const json = JSON.stringify(value, (_key, item) =>
      typeof item === 'bigint' ? item.toString() + 'n' : item,
    );
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
};
const logger = (level) => (...args) => {
  let message;
  try {
    message = args.map(format).join(' ');
  } catch {
    message = '[unprintable value]';
  }
  hostLog(level, message.length > maxChars ? message.slice(0, maxChars) + '…' : message);
};
const define = (name, value) =>
  Object.defineProperty(globalThis, name, {
    value: Object.freeze(value),
    writable: false,
    configurable: false,
    enumerable: false,
  });
define('console', {
  log: logger('info'),
  info: logger('info'),
  debug: logger('debug'),
  trace: logger('debug'),
  warn: logger('warn'),
  error: logger('error'),
});
define('crypto', { randomUUID: () => hostUuid() });
define('weir', {
  fetch: async (connectionId, request) => {
    let json;
    try {
      json = JSON.stringify(request === undefined ? {} : request);
    } catch {
      throw new TypeError('weir.fetch request must be JSON-serialisable.');
    }
    const reply = JSON.parse(
      await hostFetch.apply(undefined, [connectionId, json], {
        arguments: { copy: true },
        result: { promise: true, copy: true },
      }),
    );
    if (reply.ok) return JSON.parse(reply.json);
    const error = reply.name === 'TypeError' ? new TypeError(reply.message) : new Error(reply.message);
    if (reply.name !== 'TypeError') error.name = reply.name;
    throw error;
  },
});
// WebAssembly memory is allocated outside the V8 heap; code steps do not need it.
delete globalThis.WebAssembly;
`;

// Runs the compiled step. `$0` is the input. Returns a tagged tuple so the host can tell the
// step's own errors apart from the isolate being stopped.
const runner = (compiled: string) => `
'use strict';
const input = $0;
const maxBytes = $1;
// Taken before the step runs, so code that replaces JSON.stringify cannot change the result format.
const stringify = JSON.stringify;
const describe = (error) => {
  try {
    if (error instanceof Error) return [String(error.name), String(error.message)];
    return ['Error', typeof error === 'string' ? error : String(error)];
  } catch {
    return ['Error', 'The code threw a value that cannot be read.'];
  }
};
return (async () => {
  const module = { exports: {} };
  try {
    (function (module, exports) {
${compiled}
    }).call(undefined, module, module.exports);
  } catch (error) {
    return ['throw', ...describe(error)];
  }
  const exported = module.exports;
  const main =
    exported !== null && typeof exported === 'object' && 'default' in exported
      ? exported.default
      : exported;
  if (typeof main !== 'function') return ['invalid_source'];
  let value;
  try {
    value = await main(input);
  } catch (error) {
    return ['throw', ...describe(error)];
  }
  let json;
  try {
    json = stringify(value === undefined ? null : value, (_key, item) => {
      const kind = typeof item;
      if (kind === 'bigint' || kind === 'function' || kind === 'symbol') {
        throw new TypeError('a ' + kind + ' cannot be converted to JSON');
      }
      return item;
    });
  } catch (error) {
    return ['invalid_result', describe(error)[1]];
  }
  if (json === undefined) json = 'null';
  // A UTF-16 code unit is at least one UTF-8 byte, so this bound is safe; the host checks bytes.
  if (json.length > maxBytes) return ['too_large', String(json.length)];
  return ['ok', json];
})();
`;

const formatSeconds = (ms: number): string =>
  ms % 1000 === 0
    ? `${ms / 1000} second${ms === 1000 ? '' : 's'}`
    : `${Number((ms / 1000).toFixed(3))} seconds`;

const tooLarge = (bytes: number): SandboxErrorBody => ({
  code: 'result_too_large',
  message: `The return value is larger than ${SANDBOX_RESULT_MAX_BYTES / 1024} KB (${Math.ceil(bytes / 1024)} KB). Return less data, or only the fields later steps need.`,
});

class LogCollector {
  readonly entries: SandboxLog[] = [];
  private dropped = 0;

  constructor(private readonly startedAt: number) {}

  add = (level: unknown, message: unknown): void => {
    if (this.entries.length >= SANDBOX_LOG_MAX_ENTRIES) {
      this.dropped += 1;
      return;
    }
    const known = SANDBOX_LOG_LEVELS.includes(level as SandboxLogLevel);
    this.entries.push({
      level: known ? (level as SandboxLogLevel) : 'info',
      message: String(message).slice(0, SANDBOX_LOG_MESSAGE_MAX_CHARS + 1),
      atMs: this.elapsed(),
    });
  };

  elapsed(): number {
    return Math.max(0, Math.round(performance.now() - this.startedAt));
  }

  finish(): SandboxLog[] {
    if (this.dropped > 0) {
      this.entries.push({
        level: 'warn',
        message: `${this.dropped} more log line${this.dropped === 1 ? ' was' : 's were'} dropped. Code steps keep the first ${SANDBOX_LOG_MAX_ENTRIES}.`,
        atMs: this.elapsed(),
      });
      this.dropped = 0;
    }
    return this.entries;
  }
}

/**
 * Wraps the fetch bridge so it never rejects on the host: the isolate gets `{ ok, json }` or
 * `{ ok: false, name, message }` and rethrows inside, so no host-side rejection goes unhandled.
 */
const settle =
  (bridge: FetchBridge) =>
  async (connectionId: unknown, requestJson: unknown): Promise<string> => {
    try {
      return JSON.stringify({ ok: true, json: await bridge(connectionId, requestJson) });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      const message = error instanceof Error ? error.message : 'weir.fetch failed.';
      return JSON.stringify({ ok: false, name, message });
    }
  };

type RunOutcome = { ok: true; value: unknown } | { ok: false; error: SandboxErrorBody };

function interpret(tuple: unknown): RunOutcome {
  const [tag, first, second] = Array.isArray(tuple) ? (tuple as unknown[]) : [];
  switch (tag) {
    case 'ok': {
      const json = String(first);
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > SANDBOX_RESULT_MAX_BYTES) return { ok: false, error: tooLarge(bytes) };
      try {
        return { ok: true, value: JSON.parse(json) };
      } catch {
        return {
          ok: false,
          error: { code: 'invalid_result', message: 'The return value must be JSON-serialisable.' },
        };
      }
    }
    case 'too_large':
      return { ok: false, error: tooLarge(Number(first)) };
    case 'invalid_result':
      return {
        ok: false,
        error: {
          code: 'invalid_result',
          message: `The return value must be JSON-serialisable: ${String(first).slice(0, 500)}.`,
        },
      };
    case 'invalid_source':
      return {
        ok: false,
        error: {
          code: 'invalid_source',
          message:
            'The code must export a default function, for example: export default async ({ event }) => ({ ok: true })',
        },
      };
    case 'throw':
      return {
        ok: false,
        error: {
          code: 'runtime_error',
          name: String(first).slice(0, 100),
          message: String(second).slice(0, SANDBOX_LOG_MESSAGE_MAX_CHARS),
        },
      };
    default:
      return {
        ok: false,
        error: {
          code: 'internal_error',
          message: 'The sandbox could not read the result of the code. Try again.',
        },
      };
  }
}

/** Executes one code step. Never throws for anything the code does; failures are results. */
export async function executeStep(
  request: SandboxExecuteRequest,
  deps: ExecuteDeps = {},
): Promise<SandboxExecuteResponse> {
  const startedAt = performance.now();
  const deadline = startedAt + request.timeoutMs;
  const logs = new LogCollector(startedAt);
  const simulated: SandboxSimulatedRequest[] = [];
  const done = (outcome: RunOutcome): SandboxExecuteResponse => {
    const durationMs = logs.elapsed();
    const base = {
      logs: logs.finish(),
      durationMs,
      ...(simulated.length > 0 ? { simulated } : {}),
    };
    return outcome.ok
      ? { ok: true, value: outcome.value, ...base }
      : { ok: false, error: outcome.error, ...base };
  };

  const compiled = await compileStep(request.source);
  if (!compiled.ok) {
    return done({ ok: false, error: { code: 'compile_error', message: compiled.message } });
  }

  const abort = new AbortController();
  const isolate = new ivm.Isolate({
    memoryLimit: request.memoryMb,
    ...(deps.onCatastrophicError ? { onCatastrophicError: deps.onCatastrophicError } : {}),
  });
  let stoppedByWallClock = false;
  const wallClock = setTimeout(() => {
    stoppedByWallClock = true;
    abort.abort();
    if (!isolate.isDisposed) isolate.dispose();
  }, request.timeoutMs + WALL_CLOCK_GRACE_MS);

  try {
    const context = await isolate.createContext();
    const bridge = createFetchBridge({
      capability: request.capability,
      signal: abort.signal,
      onSimulated: (request) => simulated.push(request),
      ...(deps.callbackHeaders ? { headers: deps.callbackHeaders } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    await context.evalClosure(
      BOOTSTRAP,
      [
        new ivm.Callback(logs.add),
        new ivm.Callback(() => randomUUID()),
        new ivm.Reference(settle(bridge)),
        SANDBOX_LOG_MESSAGE_MAX_CHARS,
      ],
      {
        timeout: Math.max(1, Math.ceil(deadline - performance.now())),
        filename: 'weir:bootstrap',
      },
    );
    const tuple: unknown = await context.evalClosure(
      runner(compiled.code),
      [new ivm.ExternalCopy(request.input).copyInto(), SANDBOX_RESULT_MAX_BYTES],
      {
        timeout: Math.max(1, Math.ceil(deadline - performance.now())),
        filename: STEP_FILENAME,
        result: { promise: true, copy: true },
      },
    );
    return done(interpret(tuple));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/memory limit/i.test(message)) {
      return done({
        ok: false,
        error: {
          code: 'memory_limit',
          message: `The code used more than ${request.memoryMb} MB of memory and was stopped.`,
        },
      });
    }
    if (stoppedByWallClock || /timed out/i.test(message)) {
      return done({
        ok: false,
        error: {
          code: 'timeout',
          message: `The code ran for longer than ${formatSeconds(request.timeoutMs)} and was stopped.`,
        },
      });
    }
    return done({
      ok: false,
      error: { code: 'internal_error', message: 'The sandbox failed to run the code. Try again.' },
    });
  } finally {
    clearTimeout(wallClock);
    abort.abort();
    if (!isolate.isDisposed) isolate.dispose();
  }
}
