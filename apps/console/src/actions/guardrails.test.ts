// saveAgentBudgetAction: a malformed agent ID answers "not found", not a generic failure.

import { describe, expect, it, vi } from 'vitest';

const setAgentBudget = vi.fn();

vi.mock('@weir/core', () => ({
  setAgentBudget: (...args: unknown[]) => setAgentBudget(...args),
  listAgentRows: vi.fn(),
  listInterventions: vi.fn(),
  simulateRunawayLoop: vi.fn(),
  updatePolicies: vi.fn(),
}));
vi.mock('../server/tenant-context', () => ({
  getTenantContext: async () => ({ org: { id: 'org_1' }, workspace: { id: 'ws_1' } }),
}));

const { saveAgentBudgetAction } = await import('./guardrails');
const params = { org: 'nqg', ws: 'ws_1' };

describe('saveAgentBudgetAction', () => {
  it('answers not found for a malformed agent ID without calling the service', async () => {
    for (const bad of [42, '', 'x'.repeat(101), null]) {
      expect(await saveAgentBudgetAction(params, bad, {})).toEqual({
        ok: false,
        code: 'not_found',
        error: 'Agent not found.',
      });
    }
    expect(setAgentBudget).not.toHaveBeenCalled();
  });

  it('passes a well-formed ID to the service', async () => {
    setAgentBudget.mockResolvedValueOnce({ id: 'agt_1', name: 'Guest desk', changed: true });
    expect(await saveAgentBudgetAction(params, 'agt_1', { budget: 1 })).toEqual({
      ok: true,
      value: { id: 'agt_1', name: 'Guest desk', changed: true },
    });
  });
});
