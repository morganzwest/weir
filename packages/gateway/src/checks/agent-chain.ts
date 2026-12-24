// FR-22 #7 Agent chain limit (D-131): an agent may not publish into a correlation that, with it,
// would have more distinct publishing agents than `policy.maxAgents`. Only a publishing agent can
// add an agent to a chain, so other sources pass. The workspace lock (D-77) makes the count
// race-free.

import type { CheckContext, CheckOutcome } from '../types';

export async function checkAgentChain({
  event,
  policy,
  facts,
}: CheckContext): Promise<CheckOutcome> {
  if (event.source.kind !== 'agent') return { ok: true, d: 'Not an agent source' };
  const max = policy.maxAgents;
  // Authentication already required an agent ID bound to the agent runtime (D-78).
  const agentId = event.source.id ?? '';
  // Counting one past the limit is enough to know it is exceeded.
  // Test and live events never share a chain count (D-32).
  const others = await facts.otherAgentsInChain(event.correlationId, agentId, max, event.test);
  const n = others + 1;
  const d = `${n} of ${max} agents in this chain`;
  if (n > max) {
    return {
      ok: false,
      d,
      reason: `Agent chain limit exceeded (${n} of ${max} agents): too many agents in one chain`,
    };
  }
  return { ok: true, d };
}
