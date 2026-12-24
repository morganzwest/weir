// Agent usage on a step across attempts (SPEC §6.4 `agent`, FR-44, D-99, D-125): every attempt
// that reached the model spent tokens and money, valid answer or not, so the step's `agent` record
// sums usage over its attempts while the model, prompt hash and retrieved chunks describe the
// latest call. Pure.

import { type StepAgent, stepAgentSchema } from '@weir/schemas';

/** `next` with the usage of the step's earlier attempts (`previous`, as stored) added. */
export function mergeStepAgent(previous: unknown, next: StepAgent): StepAgent {
  const parsed = previous ? stepAgentSchema.safeParse(previous) : null;
  if (!parsed?.success) return { ...next, calls: next.calls ?? 1 };
  const before = parsed.data;
  return {
    ...next,
    tokensIn: before.tokensIn + next.tokensIn,
    tokensOut: before.tokensOut + next.tokensOut,
    costMicroPence: before.costMicroPence + next.costMicroPence,
    ...(before.costUnknown || next.costUnknown ? { costUnknown: true as const } : {}),
    calls: (before.calls ?? 1) + (next.calls ?? 1),
  };
}
