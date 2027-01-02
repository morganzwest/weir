// Run flow and For each steps (D-244 to D-249). A call is an event published through
// gateway.publish() as the flow, with `meta.call` naming the called flow and this step: the router
// starts the child run in the publish transaction, so the handler never writes to the database
// (golden rule 4). The derived key `drv:call:runId:nodeId:attempt[:item]` makes an attempt that
// runs again after a crash start each child once.
//
// The handler is level-triggered: the advancer hands it the step's children (all attempts) and it
// decides from them alone. A waiting step parks the run until a child finishes; the child's end
// wakes the run and the step runs again on the same attempt (D-246). Children from before a manual
// retry are kept when they completed and started again when they did not (D-249).

import {
  CALL_COPY,
  CALL_DEFAULTS,
  CALLABLE_TRIGGER_KINDS,
  type ChildFailureOption,
  type ForeachItemResult,
  type GatewayCheckName,
  ITEM_TEMPLATE_ROOTS,
  isActiveRunStatus,
  parseTemplate,
  renderTemplate,
  type TemplateContext,
  type TemplateWarning,
  ValidationFailed,
} from '@weir/schemas';
import type {
  CallContext,
  CallTarget,
  ChildRun,
  RunContext,
  StepDeps,
  StepHandlerEntry,
  StepLogInput,
  StepOutcome,
} from '../types';

/** Checks whose refusal heals on its own, so the step tries again (D-19). */
const RETRYABLE_CHECKS: ReadonlySet<GatewayCheckName> = new Set(['Rate limit', 'Budget']);

/** One attempt publishes at most 20 calls (For each concurrency); anything slower is stuck. */
const CALL_TIMEOUT_MS = 60_000;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

const fail = (error: string, retryable = false, extra: Partial<StepOutcome> = {}): StepOutcome =>
  ({ kind: 'failed', error, retryable, ...extra }) as StepOutcome;

/**
 * Renders the inputs of one child: one template per input field; For each inputs may read
 * `{{ item }}`. An input whose path is missing is left out (so an optional field stays absent and
 * a required one is reported by the called flow by name), with a warning.
 */
export function renderCallInput(
  input: Readonly<Record<string, string>> | undefined,
  context: TemplateContext,
  withItem: boolean,
): { value: Record<string, unknown>; warnings: TemplateWarning[] } {
  const value: Record<string, unknown> = {};
  const warnings: TemplateWarning[] = [];
  const seen = new Set<string>();
  for (const [key, template] of Object.entries(input ?? {})) {
    const parsed = parseTemplate(template, withItem ? ITEM_TEMPLATE_ROOTS : undefined);
    if (!parsed.ok) throw new TypeError(`Template can't be read: ${parsed.detail}`);
    const rendered = renderTemplate(parsed.template, context);
    for (const warning of rendered.warnings) {
      if (seen.has(warning.path)) continue;
      seen.add(warning.path);
      warnings.push(warning);
    }
    const [only] = parsed.template.parts;
    const missing =
      parsed.template.parts.length === 1 && only?.kind === 'path' && rendered.warnings.length > 0;
    if (missing) continue;
    Object.defineProperty(value, key, {
      value: rendered.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { value, warnings };
}

/** Why the called flow cannot be called now, or null. */
function targetProblem(target: CallTarget | null): string | null {
  if (!target) return CALL_COPY.step.notFound;
  if (!target.published || !target.triggerName || !target.triggerKind) {
    return CALL_COPY.step.notPublished(target.name);
  }
  if (!(CALLABLE_TRIGGER_KINDS as readonly string[]).includes(target.triggerKind)) {
    return CALL_COPY.step.notCallable(target.name);
  }
  return null;
}

/**
 * The child this step uses for `item` (null for Run flow): the newest one, unless it is from
 * before a manual retry and did not complete; then the item runs again (D-249).
 */
export function currentChild(call: CallContext, item: number | null): ChildRun | undefined {
  let latest: ChildRun | undefined;
  for (const child of call.children) {
    if (child.item !== item) continue;
    if (!latest || child.attempt >= latest.attempt) latest = child;
  }
  if (!latest) return undefined;
  const earlierSeries = latest.attempt < call.firstAttempt;
  if (earlierSeries && latest.status !== 'completed' && !isActiveRunStatus(latest.status)) {
    return undefined;
  }
  return latest;
}

type Start =
  | { kind: 'started'; runId: string }
  | { kind: 'duplicate' }
  | { kind: 'failed'; error: string; retryable: boolean };

/** Publishes one call (D-244): the router starts the child and reports it in `routed.call`. */
async function startChild(
  node: { id: string },
  context: RunContext,
  deps: StepDeps,
  target: CallTarget,
  data: Record<string, unknown>,
  options: { item?: number; wait: boolean },
): Promise<Start> {
  const { run } = context;
  const call = context.call as CallContext;
  if (!deps.publish) return { kind: 'failed', error: CALL_COPY.step.noPublisher, retryable: false };
  const item = options.item === undefined ? {} : { item: options.item };
  let result: Awaited<ReturnType<NonNullable<StepDeps['publish']>>>;
  try {
    result = await deps.publish({
      name: target.triggerName as string,
      data,
      source: { kind: 'flow', id: run.flowId, label: run.flowName },
      principal: {
        kind: 'internal',
        service: 'flow',
        id: run.flowId,
        workspaceId: run.workspaceId,
      },
      correlationId: run.correlationId,
      causationId: run.eventId,
      idempotencyBasis: {
        kind: 'call',
        runId: run.id,
        nodeId: node.id,
        attempt: deps.attempt,
        ...item,
      },
      // D-249: a test run's children are test runs.
      ...(run.test ? { test: true } : {}),
      meta: {
        fromRun: run.id,
        // ADR 0009: the children of a test run that is run for real are too.
        ...(run.test && context.event.meta.testEffects ? { testEffects: 'real' } : {}),
        call: {
          flowId: target.flowId,
          parentRunId: run.id,
          parentStepId: call.stepId,
          attempt: deps.attempt,
          ...item,
          wait: options.wait,
        },
      },
    });
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const detail = error.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
      return {
        kind: 'failed',
        error: CALL_COPY.step.refused(target.name, detail.join('; ') || error.message),
        retryable: false,
      };
    }
    throw error; // infrastructure: the advancer retries the attempt
  }
  if (result.accepted) {
    const routed = result.routed.call;
    if (routed?.status === 'started') return { kind: 'started', runId: routed.runId };
    return {
      kind: 'failed',
      error: CALL_COPY.step.refused(target.name, routed?.message ?? CALL_COPY.step.notFound),
      retryable: false,
    };
  }
  const failed = result.checks.find((check) => check.ok === false);
  // The key is derived from this very attempt, so the original call is ours (D-06, D-19).
  if (failed?.k === 'Idempotency' && result.duplicateOf) return { kind: 'duplicate' };
  return {
    kind: 'failed',
    error: CALL_COPY.step.blocked(target.name, result.event.reason ?? 'blocked'),
    retryable: failed !== undefined && RETRYABLE_CHECKS.has(failed.k),
  };
}

const childFailedOutcome = (
  flow: string,
  child: ChildRun,
  onFailure: ChildFailureOption,
  base: { input: unknown; logs: StepLogInput[] },
): StepOutcome => {
  if (onFailure === 'continue') {
    return {
      kind: 'completed',
      output: { runId: child.runId, status: child.status, output: null, error: child.error },
      ...base,
      logs: [...base.logs, { level: 'warn', msg: CALL_COPY.step.finished(flow, child.status) }],
    };
  }
  return fail(CALL_COPY.step.childFailed(flow, child.status, child.error), false, base);
};

export const subflowHandler: StepHandlerEntry<'subflow'> = {
  timeoutMs: () => CALL_TIMEOUT_MS,
  async run(node, context, deps): Promise<StepOutcome> {
    const { cfg } = node;
    const call = context.call;
    if (!call) return fail(CALL_COPY.step.noContext);
    const problem = targetProblem(call.target);
    if (problem || !call.target) return fail(problem ?? CALL_COPY.step.notFound);
    const target = call.target;
    const mode = cfg.mode ?? CALL_DEFAULTS.mode;
    const onFailure = cfg.onFailure ?? CALL_DEFAULTS.onFailure;
    const rendered = renderCallInput(cfg.input, context.template, false);
    const input = { flowId: target.flowId, flow: target.name, mode, input: rendered.value };
    const logs = warningLogs(rendered.warnings);
    const base = { input, logs };

    const child = currentChild(call, null);
    if (!child) {
      const started = await startChild(node, context, deps, target, rendered.value, {
        wait: mode === 'wait',
      });
      if (started.kind === 'failed') return fail(started.error, started.retryable, base);
      if (started.kind === 'started' && mode === 'detach') {
        return {
          kind: 'completed',
          output: { runId: started.runId, status: 'started' },
          ...base,
          logs: [...logs, { level: 'info', msg: CALL_COPY.step.started(target.name) }],
        };
      }
      return {
        kind: 'waiting',
        until: 'children',
        reason:
          started.kind === 'duplicate'
            ? CALL_COPY.step.duplicate
            : CALL_COPY.step.waiting(target.name),
        ...base,
        logs: [...logs, { level: 'info', msg: CALL_COPY.step.started(target.name) }],
      };
    }
    if (mode === 'detach') {
      return { kind: 'completed', output: { runId: child.runId, status: 'started' }, ...base };
    }
    if (isActiveRunStatus(child.status)) {
      return { kind: 'waiting', until: 'children', reason: CALL_COPY.step.waiting(target.name) };
    }
    if (child.status !== 'completed')
      return childFailedOutcome(target.name, child, onFailure, base);
    return {
      kind: 'completed',
      output: { runId: child.runId, status: child.status, output: child.output, error: null },
      ...base,
      logs: [
        ...logs,
        {
          level: 'info',
          msg:
            child.attempt < call.firstAttempt
              ? CALL_COPY.step.reused(target.name)
              : CALL_COPY.step.finished(target.name, child.status),
        },
      ],
    };
  },
};

export const foreachHandler: StepHandlerEntry<'foreach'> = {
  timeoutMs: () => CALL_TIMEOUT_MS,
  async run(node, context, deps): Promise<StepOutcome> {
    const { cfg } = node;
    const call = context.call;
    if (!call) return fail(CALL_COPY.step.noContext);
    const problem = targetProblem(call.target);
    if (problem || !call.target) return fail(problem ?? CALL_COPY.step.notFound);
    const target = call.target;

    const list = renderTemplate(cfg.items, context.template);
    const [missing] = list.warnings;
    if (missing) return fail(CALL_COPY.step.listMissing(missing.path));
    if (!Array.isArray(list.value)) return fail(CALL_COPY.step.notList);
    const items: readonly unknown[] = list.value;
    const max = cfg.maxItems ?? CALL_DEFAULTS.maxItems;
    if (items.length > max) return fail(CALL_COPY.step.tooMany(items.length, max));
    const input = { flowId: target.flowId, flow: target.name, items: items.length };
    if (items.length === 0) {
      return { kind: 'completed', output: { items: [], total: 0, completed: 0, failed: 0 }, input };
    }
    const concurrency = cfg.concurrency ?? CALL_DEFAULTS.concurrency;
    const onFailure = cfg.onItemFailure ?? CALL_DEFAULTS.onFailure;

    const current = items.map((_, index) => currentChild(call, index));
    let active = current.filter((c) => c && isActiveRunStatus(c.status)).length;
    const failedIndexes = current.flatMap((c, index) =>
      c && !isActiveRunStatus(c.status) && c.status !== 'completed' ? [index] : [],
    );
    const stopStarting = onFailure === 'fail' && failedIndexes.length > 0;

    const logs: StepLogInput[] = [];
    let started = 0;
    let blocked: { error: string } | null = null;
    if (!stopStarting) {
      for (let index = 0; index < items.length && active < concurrency; index += 1) {
        if (current[index]) continue;
        const rendered = renderCallInput(
          cfg.input,
          { ...context.template, item: items[index] },
          true,
        );
        logs.push(...warningLogs(rendered.warnings));
        const start = await startChild(node, context, deps, target, rendered.value, {
          item: index,
          wait: true,
        });
        if (start.kind === 'failed') {
          if (!start.retryable) {
            return fail(`${CALL_COPY.page.item(index)}: ${start.error}`, false, { input, logs });
          }
          blocked = { error: start.error };
          break;
        }
        active += 1;
        started += 1;
      }
    }
    if (started > 0) {
      logs.push({ level: 'info', msg: CALL_COPY.step.startedItems(started, target.name) });
    }
    if (active > 0) {
      return {
        kind: 'waiting',
        until: 'children',
        reason: CALL_COPY.step.waitingItems(active, items.length, target.name),
        input,
        logs,
      };
    }
    if (blocked) return fail(blocked.error, true, { input, logs });

    const results: ForeachItemResult[] = current.flatMap((child, index) =>
      child
        ? [
            {
              index,
              runId: child.runId,
              status: child.status,
              output: child.status === 'completed' ? child.output : null,
              error: child.status === 'completed' ? null : child.error,
            },
          ]
        : [],
    );
    const failed = results.filter((r) => r.status !== 'completed');
    if (onFailure === 'fail' && failed.length > 0) {
      const [first] = failed;
      return fail(
        CALL_COPY.step.itemsFailed(
          failed.length,
          items.length,
          first?.index ?? 0,
          first?.error ?? first?.status ?? 'failed',
        ),
        false,
        { input, logs },
      );
    }
    return {
      kind: 'completed',
      output: {
        items: results,
        total: items.length,
        completed: results.length - failed.length,
        failed: failed.length,
      },
      input,
      logs: [
        ...logs,
        {
          level: failed.length > 0 ? 'warn' : 'info',
          msg: CALL_COPY.step.itemsFinished(
            results.length - failed.length,
            items.length,
            target.name,
          ),
        },
      ],
    };
  },
};
