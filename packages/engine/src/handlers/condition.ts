// Condition step (T2.7, SPEC FR-61, §6.3 condition, Appendix A build#8, D-107): compares a field of
// an upstream step's output with the configured value (`eq`, `neq`, `in`) and leaves through
// `true` or `false`. Pure: reads only the run's checkpoints. Logs name paths, never values, since
// step outputs can hold personal data (D-99).

import { evaluateCondition, missingPathMessage, nodeById } from '@weir/schemas';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

export const CONDITION_COPY = {
  missingStep: 'The step this condition reads is not in the flow.',
  notRun: (step: string) =>
    `${step} has not run in this run (it is on another branch); used null instead.`,
  result: (result: boolean) => `Condition is ${result}, continuing on the ${result} branch`,
} as const;

/** `steps["Step name"].field`, as builders write it in templates. */
const stepPath = (step: string, field: string) => `steps[${JSON.stringify(step)}].${field}`;

export const conditionHandler: StepHandlerEntry<'condition'> = {
  timeoutMs: () => 5_000,
  async run(node, context): Promise<StepOutcome> {
    const { cfg } = node;
    const source = context.definition ? nodeById(context.definition, cfg.stepNodeId) : undefined;
    if (!source) return { kind: 'failed', error: CONDITION_COPY.missingStep, retryable: false };

    const ran = Object.hasOwn(context.steps, source.name);
    const evaluated = evaluateCondition(cfg, ran ? context.steps[source.name] : undefined);
    const logs: StepLogInput[] = ran
      ? evaluated.warnings.map(() => ({
          level: 'warn',
          msg: missingPathMessage(stepPath(source.name, cfg.field)),
        }))
      : [{ level: 'warn', msg: CONDITION_COPY.notRun(source.name) }];
    logs.push({ level: 'info', msg: CONDITION_COPY.result(evaluated.result) });

    return {
      kind: 'completed',
      port: evaluated.result ? 'true' : 'false',
      output: { value: evaluated.value, op: cfg.op, expected: cfg.value, result: evaluated.result },
      input: { step: source.name, field: cfg.field, op: cfg.op, value: cfg.value },
      logs,
    };
  },
};
