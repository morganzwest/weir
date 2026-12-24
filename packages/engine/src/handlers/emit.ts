// Emit step (T2.7, SPEC FR-20, FR-67, §6.3 emit, §7.2 step 7, D-06, D-18, D-19, D-107): publishes
// an event through gateway.publish() as the flow, in the run's correlation, caused by the run's
// trigger event (so hop = trigger hop + 1, derived by the gateway, D-79), with `meta.fromRun`.
// The derived idempotency key `drv:emit:runId:nodeId:attempt` makes an attempt that runs again
// after a crash publish once: the gateway refuses the second copy as a duplicate, which counts as
// success.

import {
  type GatewayCheckName,
  renderTemplateRecord,
  type TemplateWarning,
  ValidationFailed,
} from '@weir/schemas';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

/** Checks whose refusal heals on its own, so the step retries (D-19). */
const RETRYABLE_CHECKS: ReadonlySet<GatewayCheckName> = new Set(['Rate limit', 'Budget']);

/** One publish holds a short transaction; anything slower is stuck. */
const EMIT_TIMEOUT_MS = 30_000;

/** Step copy (British English, no personal data: names of events and paths only). */
export const EMIT_COPY = {
  dryRun: 'Test run: event not published (dry run)',
  published: (event: string, hop: number) => `Published ${event} at hop ${hop}`,
  duplicate: 'Already published by this attempt before an interruption; kept the first event',
  blocked: (event: string, reason: string) => `Gateway blocked ${event}: ${reason}`,
  refused: (event: string, detail: string) => `Gateway refused ${event}: ${detail}`,
  noPublisher: 'This engine cannot publish events.',
} as const;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

function refusal(error: ValidationFailed): string {
  const issues = error.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
  return issues.length > 0 ? issues.join('; ') : error.message;
}

export const emitHandler: StepHandlerEntry<'emit'> = {
  timeoutMs: () => EMIT_TIMEOUT_MS,
  async run(node, context, deps): Promise<StepOutcome> {
    const { cfg } = node;
    const { run } = context;
    // D-18: only the mapped keys, plus the topic; no mapping sends `{}`.
    const rendered = renderTemplateRecord(cfg.data ?? {}, context.template);
    const data: Record<string, unknown> = { ...rendered.value };
    if (cfg.topic !== undefined) data.topic = cfg.topic;
    const input = { event: cfg.event, data };
    const logs = warningLogs(rendered.warnings);

    if (run.test) {
      // FR-67: test runs never publish.
      return {
        kind: 'completed',
        output: { dryRun: true, event: cfg.event },
        input,
        logs: [...logs, { level: 'info', msg: EMIT_COPY.dryRun }],
      };
    }
    if (!deps.publish) {
      return { kind: 'failed', error: EMIT_COPY.noPublisher, retryable: false, input, logs };
    }

    let result: Awaited<ReturnType<typeof deps.publish>>;
    try {
      result = await deps.publish({
        name: cfg.event,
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
        idempotencyBasis: { kind: 'emit', runId: run.id, nodeId: node.id, attempt: deps.attempt },
        meta: { fromRun: run.id },
      });
    } catch (error) {
      if (error instanceof ValidationFailed) {
        return {
          kind: 'failed',
          error: EMIT_COPY.refused(cfg.event, refusal(error)),
          retryable: false,
          input,
          logs,
        };
      }
      throw error; // infrastructure: the advancer retries the attempt
    }

    if (result.accepted) {
      return {
        kind: 'completed',
        output: {
          eventId: result.event.id,
          event: cfg.event,
          status: 'accepted',
          hop: result.event.hop,
          runIds: result.routed.runIds,
        },
        input,
        logs: [...logs, { level: 'info', msg: EMIT_COPY.published(cfg.event, result.event.hop) }],
      };
    }

    const failed = result.checks.find((check) => check.ok === false);
    if (failed?.k === 'Idempotency' && result.duplicateOf) {
      // The key is derived from this very attempt, so the original is ours (D-06, D-19).
      return {
        kind: 'completed',
        output: {
          eventId: result.duplicateOf,
          event: cfg.event,
          status: 'accepted',
          duplicate: true,
        },
        input,
        logs: [...logs, { level: 'info', msg: EMIT_COPY.duplicate }],
      };
    }
    return {
      kind: 'failed',
      error: EMIT_COPY.blocked(cfg.event, result.event.reason ?? 'blocked'),
      retryable: failed !== undefined && RETRYABLE_CHECKS.has(failed.k),
      input,
      logs,
    };
  },
};
