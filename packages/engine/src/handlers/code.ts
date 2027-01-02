// The `code` step handler (SPEC §7.5, FR-61, SEC-05, D-62, D-100, D-108). It posts the step's
// TypeScript and the run's `{ event, steps, run }` to the sandbox with the shared secret, inside an
// engine-side client span whose `traceparent` the sandbox forwards on capability callbacks. When
// the step lists connections it mints a capability token bound to `runId:nodeId:attempt`, the
// tenant and exactly those connections, valid only until the step's time is up.
//
// Outcomes: the code's return value completes the step; the captured console becomes step logs.
// Failures are retryable when trying again can help (the sandbox was busy, unreachable or failed
// internally; or code that calls connections threw or ran out of time, since services recover),
// and not retryable when the same code with the same input will fail the same way (compile and
// source errors, memory, invalid or oversized results, pure code that throws or loops, and
// TypeError, ReferenceError, SyntaxError or RangeError anywhere).
//
// The handler writes nothing to the database, reads time from `deps.clock` and never logs the
// source, input, value or captured logs (golden rule 8).

import { context, propagation, SpanKind } from '@opentelemetry/api';
import {
  SANDBOX_EXECUTE_PATH,
  SANDBOX_REQUEST_MAX_BYTES,
  SANDBOX_SOURCE_MAX_BYTES,
  SANDBOX_TIMEOUT_DEFAULT_MS,
  type SandboxErrorBody,
  type SandboxExecuteRequestInput,
  type SandboxExecuteResponse,
  type SandboxLog,
  STEP_LIMITS,
  sandboxExecuteResponseSchema,
  simulatesChanges,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { CapabilityKeys } from '../capability';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

/** How long the engine waits for the sandbox beyond the code's own limit: queueing and startup. */
export const SANDBOX_OVERHEAD_MS = 15_000;
/** Extra time the advancer gives the attempt beyond the HTTP wait, so the handler answers first. */
const HANDLER_GRACE_MS = 5_000;
/** Tries when the sandbox answers `503 busy` (the first included). */
const BUSY_TRIES = 3;
const BUSY_WAIT_MAX_MS = 2_000;

/** Copy for failures the engine itself reports (sandbox errors carry their own messages). */
export const CODE_COPY = {
  sourceTooLarge: `The code is larger than ${SANDBOX_SOURCE_MAX_BYTES / 1024} KB. Move data out of the code or split the step.`,
  inputTooLarge: `The step input (trigger event and earlier step outputs) is larger than ${SANDBOX_REQUEST_MAX_BYTES / 1024 / 1024} MB.`,
  compile: (message: string) => `The code does not compile: ${message}`,
  busy: 'The code sandbox is busy. The step will be tried again.',
  unreachable: 'The code sandbox could not be reached.',
  noAnswer: 'The code sandbox did not answer in time.',
  misconfigured: 'The engine could not authenticate to the code sandbox. Check SANDBOX_SECRET.',
  refused: 'The code sandbox refused the request.',
  unreadable: 'The code sandbox sent an answer the engine cannot read.',
  simulated: (requests: number) =>
    requests === 1
      ? 'Test run: 1 weir.fetch call was simulated and not sent. See Input.'
      : `Test run: ${requests} weir.fetch calls were simulated and not sent. See Input.`,
  durationLog: (ms: number) => `Code ran in ${ms} ms`,
} as const;

export interface CodeHandlerOptions {
  /** Base URL of the sandbox, for example `http://sandbox:8080`. */
  sandboxUrl: string;
  /** `SANDBOX_SECRET`, sent as `Authorization: Bearer <secret>`. */
  sandboxSecret: string;
  /** Where the sandbox calls back for `weir.fetch` (the engine's capability server). */
  callbackUrl: string;
  /** Mints capability tokens (`ENGINE_CAPABILITY_SECRET`). */
  capabilities: CapabilityKeys;
  fetchImpl?: typeof fetch;
  /** Waits between busy retries; tests pass a no-op. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

const clip = (text: string, max: number = STEP_LIMITS.logMessageMax): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

function stepLogs(logs: readonly SandboxLog[], durationMs: number): StepLogInput[] {
  return [
    ...logs.map((log) => ({ level: log.level, msg: clip(log.message) })),
    { level: 'debug' as const, msg: CODE_COPY.durationLog(durationMs) },
  ];
}

/** Built-in error classes that signal a bug in the code rather than a failing service. */
const PROGRAMMING_ERRORS = new Set(['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError']);

/** Maps a sandbox error to the step failure (D-108 retry rules). */
function failureOf(error: SandboxErrorBody, usesConnections: boolean): StepOutcome {
  switch (error.code) {
    case 'compile_error':
      return { kind: 'failed', error: clip(CODE_COPY.compile(error.message)), retryable: false };
    case 'runtime_error': {
      const name = error.name && error.name !== 'Error' ? `${error.name}: ` : '';
      // Programming mistakes fail the same way every time, whatever the code calls.
      const retryable = usesConnections && !PROGRAMMING_ERRORS.has(error.name ?? '');
      return { kind: 'failed', error: clip(`${name}${error.message}`), retryable };
    }
    case 'timeout':
      return { kind: 'failed', error: clip(error.message), retryable: usesConnections };
    case 'internal_error':
      return { kind: 'failed', error: clip(error.message), retryable: true };
    default:
      // invalid_source, memory_limit, invalid_result, result_too_large: the same every time.
      return { kind: 'failed', error: clip(error.message), retryable: false };
  }
}

type Answer =
  { kind: 'result'; result: SandboxExecuteResponse } | { kind: 'failed'; outcome: StepOutcome };

/** Creates the `code` handler entry for `createHandlerRegistry({ code: … })`. */
export function createCodeHandler(options: CodeHandlerOptions): StepHandlerEntry<'code'> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const executeUrl = new URL(SANDBOX_EXECUTE_PATH, options.sandboxUrl).toString();
  const timeoutOf = (cfg: { timeoutMs?: number | undefined }) =>
    cfg.timeoutMs ?? SANDBOX_TIMEOUT_DEFAULT_MS;

  return {
    timeoutMs: (node) => timeoutOf(node.cfg) + SANDBOX_OVERHEAD_MS + HANDLER_GRACE_MS,
    run: async (node, run, deps) => {
      const { cfg } = node;
      const timeoutMs = timeoutOf(cfg);
      const connectionIds = cfg.connectionIds ?? [];
      const usesConnections = connectionIds.length > 0;
      const input = { timeoutMs, connectionIds };

      if (utf8Bytes(cfg.source) > SANDBOX_SOURCE_MAX_BYTES) {
        return { kind: 'failed', error: CODE_COPY.sourceTooLarge, retryable: false, input };
      }

      const request: SandboxExecuteRequestInput = {
        source: cfg.source,
        input: {
          event: run.event,
          steps: { ...run.steps },
          run: { ...(run.template.run as Record<string, unknown>) },
        },
        timeoutMs,
        memoryMb: 128,
      };
      if (usesConnections) {
        request.capability = {
          callbackUrl: options.callbackUrl,
          token: options.capabilities.mint({
            orgId: run.run.orgId,
            workspaceId: run.run.workspaceId,
            runId: run.run.id,
            nodeId: node.id,
            attempt: deps.attempt,
            idempotencyKey: deps.idempotencyKey,
            connectionIds,
            simulate: simulatesChanges(run.run, run.event),
            // Short-lived: queueing in the sandbox (at most 5 s) plus the code's own limit.
            expiresAt: deps.clock.now().getTime() + timeoutMs + 10_000,
          }),
          connectionIds,
        };
      }
      const body = JSON.stringify(request);
      if (utf8Bytes(body) > SANDBOX_REQUEST_MAX_BYTES) {
        return { kind: 'failed', error: CODE_COPY.inputTooLarge, retryable: false, input };
      }

      const answer = await span(
        'sandbox.execute',
        {
          runId: run.run.id,
          'weir.node_id': node.id,
          'weir.attempt': deps.attempt,
          'weir.sandbox.timeout_ms': timeoutMs,
          'weir.sandbox.connections': connectionIds.length,
        },
        async (active): Promise<Answer> => {
          const headers: Record<string, string> = {
            authorization: `Bearer ${options.sandboxSecret}`,
            'content-type': 'application/json',
            accept: 'application/json',
          };
          // W3C trace context of this client span: the sandbox continues it and forwards it on
          // capability callbacks, so `weir.fetch` calls join the step's trace (D-62).
          propagation.inject(context.active(), headers);
          const signal = AbortSignal.any([
            deps.signal,
            AbortSignal.timeout(timeoutMs + SANDBOX_OVERHEAD_MS),
          ]);

          for (let attempt = 1; ; attempt += 1) {
            let response: Response;
            try {
              response = await fetchImpl(executeUrl, {
                method: 'POST',
                headers,
                body,
                signal,
                redirect: 'error',
              });
            } catch {
              active.setAttribute('weir.sandbox.transport_error', true);
              return {
                kind: 'failed',
                outcome: {
                  kind: 'failed',
                  error: signal.aborted ? CODE_COPY.noAnswer : CODE_COPY.unreachable,
                  retryable: true,
                  input,
                },
              };
            }
            active.setAttribute('http.response.status_code', response.status);
            if (response.status === 503 && attempt < BUSY_TRIES) {
              await response.body?.cancel();
              const after = Number(response.headers.get('retry-after'));
              const waitMs = Number.isFinite(after) && after > 0 ? after * 1000 : 1000;
              await sleep(Math.min(waitMs, BUSY_WAIT_MAX_MS), signal);
              if (signal.aborted) {
                return {
                  kind: 'failed',
                  outcome: { kind: 'failed', error: CODE_COPY.noAnswer, retryable: true, input },
                };
              }
              continue;
            }
            if (response.status !== 200) {
              await response.body?.cancel();
              const error =
                response.status === 503
                  ? CODE_COPY.busy
                  : response.status === 401
                    ? CODE_COPY.misconfigured
                    : response.status === 413
                      ? CODE_COPY.inputTooLarge
                      : CODE_COPY.refused;
              // 4xx: the same request fails the same way; 5xx: the sandbox may recover.
              return {
                kind: 'failed',
                outcome: { kind: 'failed', error, retryable: response.status >= 500, input },
              };
            }
            let parsed: unknown;
            try {
              parsed = await response.json();
            } catch {
              parsed = undefined;
            }
            const result = sandboxExecuteResponseSchema.safeParse(parsed);
            if (!result.success) {
              return {
                kind: 'failed',
                outcome: { kind: 'failed', error: CODE_COPY.unreadable, retryable: true, input },
              };
            }
            active.setAttributes({
              'weir.sandbox.ok': result.data.ok,
              'weir.sandbox.duration_ms': result.data.durationMs,
              'weir.sandbox.log_count': result.data.logs.length,
              ...(result.data.ok ? {} : { 'weir.sandbox.error_code': result.data.error.code }),
            });
            return { kind: 'result', result: result.data };
          }
        },
        { kind: SpanKind.CLIENT },
      );

      if (answer.kind === 'failed') return answer.outcome;
      const { result } = answer;
      const logs = stepLogs(result.logs, result.durationMs);
      // ADR 0009: what a simulated test run would have sent, for the run page.
      const simulated = result.simulated ?? [];
      const shown = simulated.length > 0 ? { ...input, simulatedRequests: simulated } : input;
      if (simulated.length > 0) {
        logs.push({ level: 'info', msg: CODE_COPY.simulated(simulated.length) });
      }
      if (result.ok) {
        return { kind: 'completed', output: result.value ?? null, input: shown, logs };
      }
      return { ...failureOf(result.error, usesConnections), input: shown, logs };
    },
  };
}
