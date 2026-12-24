import { describe, expect, it } from 'vitest';
import { isAgentChange } from './agent-live-signal';

// The Agents pages refresh on ledger entries that can change what they show (D-90, D-120).

const message = (kind: string, type: string) =>
  ({
    kind: 'message',
    message: {
      seq: 1,
      type,
      subject: { kind, id: `${kind}_01h455vb4pex5vsknk084sn02q` },
      correlationId: null,
      ts: '2026-12-05T10:00:00.000Z',
    },
  }) as const;

describe('isAgentChange', () => {
  it('refreshes after an agent turn or a fallback, which change activity and usage', () => {
    expect(isAgentChange(message('turn', 'agent.turn'))).toBe(true);
    expect(isAgentChange(message('turn', 'agent.fallback'))).toBe(true);
  });

  it('refreshes after agent, contract, flow, provider, run, knowledge and voice entries and gaps', () => {
    for (const kind of ['agent', 'contract', 'flow', 'provider', 'run', 'knowledge', 'voice']) {
      expect(isAgentChange(message(kind, `${kind}.updated`))).toBe(true);
    }
    expect(isAgentChange({ kind: 'stale' })).toBe(true);
  });

  it('ignores unrelated entries and touches', () => {
    expect(isAgentChange(message('member', 'member.invited'))).toBe(false);
    expect(
      isAgentChange({
        kind: 'touch',
        touch: { topic: 'runs', subject: { kind: 'run', id: 'run_01h455vb4pex5vsknk084sn02q' } },
      }),
    ).toBe(false);
  });
});
