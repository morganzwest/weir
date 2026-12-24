// Hand off step (D-278): hands the run's conversation (the trigger event's, if any) or the run to
// people. The handler is pure (golden rule 4): it renders the reason and summary templates and
// returns the request as its output; the advancer raises the hand-off when it completes the step,
// in that transaction, with the step as its source (so a repeated attempt raises it once). Test
// runs (FR-67) never hand off. Logs never contain the reason or summary.

import {
  clipHandoffText,
  conversationIdOf,
  HANDOFF_LIMITS,
  renderTemplateText,
  type TemplateWarning,
} from '@weir/schemas';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

const HANDOFF_TIMEOUT_MS = 10_000;

export const HANDOFF_STEP_COPY = {
  dryRun: 'Test run: nothing handed off (dry run)',
  requested: (conversation: boolean) =>
    conversation ? 'Handed the conversation to the team' : 'Handed the run to the team',
  emptyReason: 'The reason is empty after filling in the values.',
} as const;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] => {
  const byPath = new Map(warnings.map((w) => [w.path, w]));
  return [...byPath.values()].map((w) => ({ level: 'warn', msg: w.message }));
};

export const handoffHandler: StepHandlerEntry<'handoff'> = {
  timeoutMs: () => HANDOFF_TIMEOUT_MS,
  async run(node, context): Promise<StepOutcome> {
    const { cfg } = node;
    const reason = renderTemplateText(cfg.reason, context.template);
    const summary = cfg.summary ? renderTemplateText(cfg.summary, context.template) : null;
    const logs = warningLogs([...reason.warnings, ...(summary?.warnings ?? [])]);
    const conversationId = conversationIdOf(context.event);
    const output = {
      reason: clipHandoffText(reason.value, HANDOFF_LIMITS.reasonMax),
      summary: clipHandoffText(summary?.value ?? '', HANDOFF_LIMITS.summaryMax),
      conversationId,
      points: cfg.points ?? null,
    };
    if (!output.reason) {
      return {
        kind: 'failed',
        error: HANDOFF_STEP_COPY.emptyReason,
        retryable: false,
        input: output,
        logs,
      };
    }
    if (context.run.test) {
      return {
        kind: 'completed',
        output: { ...output, dryRun: true },
        input: output,
        logs: [...logs, { level: 'info', msg: HANDOFF_STEP_COPY.dryRun }],
      };
    }
    return {
      kind: 'completed',
      output,
      input: output,
      logs: [...logs, { level: 'info', msg: HANDOFF_STEP_COPY.requested(conversationId !== null) }],
    };
  },
};
