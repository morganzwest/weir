import { describe, expect, it } from 'vitest';
import { checkContext } from '../test-helpers';
import { checkBudget } from './budget';

const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const agentEvent = { source: { kind: 'agent' as const, id: AGENT, label: 'Guest Experience' } };

describe('Budget check (FR-22 #4, D-123)', () => {
  it('passes sources that are not agents without reading anything', async () => {
    expect(await checkBudget(checkContext())).toEqual({ ok: true, d: 'Not an agent source' });
  });

  it('passes an agent under its daily budget and says how much is used', async () => {
    const outcome = await checkBudget(
      checkContext(agentEvent, {
        facts: {
          agentBudget: async (id) =>
            id === AGENT ? { budgetPence: 4000, spentMicroPence: 1_234_999_999 } : null,
        },
      }),
    );
    // Whole pence, rounded down.
    expect(outcome).toEqual({ ok: true, d: '£12.34 of £40.00 daily budget used' });
  });

  it('blocks an agent whose spend today is at or above its daily budget', async () => {
    for (const spent of [4000_000_000, 4000_000_001, 9000_000_000]) {
      const outcome = await checkBudget(
        checkContext(agentEvent, {
          facts: { agentBudget: async () => ({ budgetPence: 4000, spentMicroPence: spent }) },
        }),
      );
      expect(outcome).toMatchObject({
        ok: false,
        reason: 'Daily budget reached for Guest Experience',
      });
    }
  });

  it('passes one micro-penny below the budget', async () => {
    const outcome = await checkBudget(
      checkContext(agentEvent, {
        facts: { agentBudget: async () => ({ budgetPence: 100, spentMicroPence: 99_999_999 }) },
      }),
    );
    expect(outcome).toEqual({ ok: true, d: '£0.99 of £1.00 daily budget used' });
  });

  it('passes a Jev, which has no budget because it calls no model (D-257)', async () => {
    const outcome = await checkBudget(
      checkContext(agentEvent, {
        facts: { agentBudget: async () => ({ budgetPence: null, spentMicroPence: 0 }) },
      }),
    );
    expect(outcome).toEqual({ ok: true, d: 'Decision agent, no daily budget' });
  });

  it('refuses an agent that no longer exists', async () => {
    const outcome = await checkBudget(
      checkContext(agentEvent, { facts: { agentBudget: async () => null } }),
    );
    expect(outcome).toEqual({
      ok: false,
      d: 'The agent no longer exists',
      reason: 'Budget check failed: Guest Experience no longer exists',
    });
  });
});
