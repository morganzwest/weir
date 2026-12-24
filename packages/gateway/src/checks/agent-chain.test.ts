import { describe, expect, it, vi } from 'vitest';
import { checkContext } from '../test-helpers';
import { checkAgentChain } from './agent-chain';

const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const agentEvent = { source: { kind: 'agent' as const, id: AGENT, label: 'Guest Experience' } };

describe('Agent chain check (FR-22 #7, D-131)', () => {
  it('passes sources that are not agents without reading anything', async () => {
    expect(await checkAgentChain(checkContext())).toEqual({ ok: true, d: 'Not an agent source' });
  });

  it('counts the other publishing agents of the correlation plus this one', async () => {
    const otherAgentsInChain = vi.fn(async () => 2);
    const context = checkContext(agentEvent, { facts: { otherAgentsInChain } });
    expect(await checkAgentChain(context)).toEqual({ ok: true, d: '3 of 4 agents in this chain' });
    expect(otherAgentsInChain).toHaveBeenCalledWith(context.event.correlationId, AGENT, 4, false);
  });

  it('passes the agent that reaches the limit exactly', async () => {
    const context = checkContext(agentEvent, {
      policy: { maxAgents: 2 },
      facts: { otherAgentsInChain: async () => 1 },
    });
    expect(await checkAgentChain(context)).toEqual({ ok: true, d: '2 of 2 agents in this chain' });
  });

  it('blocks an agent that would take the chain past the limit', async () => {
    const context = checkContext(agentEvent, {
      policy: { maxAgents: 2 },
      facts: { otherAgentsInChain: async () => 2 },
    });
    expect(await checkAgentChain(context)).toEqual({
      ok: false,
      d: '3 of 2 agents in this chain',
      reason: 'Agent chain limit exceeded (3 of 2 agents): too many agents in one chain',
    });
  });

  it('lets a single agent publish when the limit is 1', async () => {
    const context = checkContext(agentEvent, {
      policy: { maxAgents: 1 },
      facts: { otherAgentsInChain: async () => 0 },
    });
    expect(await checkAgentChain(context)).toEqual({ ok: true, d: '1 of 1 agents in this chain' });
  });
});
