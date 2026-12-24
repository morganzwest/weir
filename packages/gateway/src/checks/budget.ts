// FR-22 #4 Budget (D-80, D-123): agent sources are refused when the agent's spend today (turns and
// flow steps since midnight in the organisation's time zone, D-120) is at or above its daily
// budget. Other sources pass. Copy from the prototype (sim-engine §1.1).

import { formatPence } from '@weir/schemas';
import type { CheckContext, CheckOutcome } from '../types';

/** Whole pence spent, rounded down so the line never shows the budget reached while it is not. */
const pence = (microPence: number) => Math.floor(microPence / 1_000_000);

export async function checkBudget({ event, facts }: CheckContext): Promise<CheckOutcome> {
  if (event.source.kind !== 'agent') return { ok: true, d: 'Not an agent source' };
  const agent = event.source.label;
  // Authentication already required an agent ID bound to the agent runtime (D-78).
  const budget = event.source.id === undefined ? null : await facts.agentBudget(event.source.id);
  if (!budget) {
    return {
      ok: false,
      d: 'The agent no longer exists',
      reason: `Budget check failed: ${agent} no longer exists`,
    };
  }
  // D-257, D-309: a decision agent has no daily budget (its Jev usage is recorded, not capped).
  if (budget.budgetPence === null) return { ok: true, d: 'Decision agent, no daily budget' };
  const d = `${formatPence(pence(budget.spentMicroPence))} of ${formatPence(budget.budgetPence)} daily budget used`;
  if (budget.spentMicroPence >= budget.budgetPence * 1_000_000) {
    return { ok: false, d, reason: `Daily budget reached for ${agent}` };
  }
  return { ok: true, d };
}
