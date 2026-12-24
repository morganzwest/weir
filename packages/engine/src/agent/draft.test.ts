import { DEFAULT_REPLY_STYLE, PLAYGROUND_SOURCE_LABEL, readAgentSnapshot } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { agentFromSnapshot, wantsPlaygroundDraft } from './draft';
import type { LlmTurnAgent } from './turn-store';

const AGENT_ID = 'ag_01jx0000000000000000000000';

const agent: LlmTurnAgent = {
  id: AGENT_ID as LlmTurnAgent['id'],
  name: 'Front desk',
  status: 'active',
  deleted: false,
  handoffOnFailure: true,
  version: 7,
  kind: 'llm',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'Live prompt.',
  temperature: 0.3,
  maxTokens: 2000,
  dailyBudgetPence: 4000,
  replyStyle: { ...DEFAULT_REPLY_STYLE },
  maxToolCalls: 3,
};

const playground = (patch: Record<string, unknown> = {}) => ({
  source: { kind: 'channel' as const, id: 'usr_1', label: PLAYGROUND_SOURCE_LABEL },
  data: { conversationId: 'play-abc' },
  meta: { conversationId: 'play-abc', agentDraft: AGENT_ID },
  ...patch,
});

describe('wantsPlaygroundDraft', () => {
  it('is true only for a Playground message that names this agent', () => {
    expect(wantsPlaygroundDraft(playground(), AGENT_ID)).toBe(true);
    expect(wantsPlaygroundDraft(playground(), 'ag_01jx0000000000000000000001')).toBe(false);
    expect(
      wantsPlaygroundDraft(playground({ meta: { conversationId: 'play-abc' } }), AGENT_ID),
    ).toBe(false);
  });

  it('never applies to a guest channel, even with the flag', () => {
    expect(
      wantsPlaygroundDraft(
        playground({ source: { kind: 'channel', id: 'webchat', label: 'Web chat' } }),
        AGENT_ID,
      ),
    ).toBe(false);
    expect(
      wantsPlaygroundDraft(
        playground({
          data: { conversationId: 'hubspot-1-2' },
          meta: { conversationId: 'hubspot-1-2', agentDraft: AGENT_ID },
        }),
        AGENT_ID,
      ),
    ).toBe(false);
  });
});

describe('agentFromSnapshot', () => {
  it('takes the settings from the snapshot and keeps the live budget', () => {
    const snapshot = readAgentSnapshot({
      kind: 'llm',
      name: 'Front desk',
      purpose: 'Answers guests.',
      provider: 'openai',
      model: 'gpt-5',
      systemPrompt: 'Draft prompt.',
      temperature: 0.7,
      maxTokens: 1000,
      dailyBudgetPence: 1,
      maxToolCalls: 6,
      handoffOnFailure: false,
      replyStyle: { tone: 'formal' },
      contracts: [],
      knowledge: [],
      subscribes: [],
    });
    if (snapshot?.kind !== 'llm') throw new Error('snapshot did not parse');
    expect(agentFromSnapshot(agent, snapshot, 7)).toMatchObject({
      version: 7,
      provider: 'openai',
      model: 'gpt-5',
      systemPrompt: 'Draft prompt.',
      temperature: 0.7,
      maxTokens: 1000,
      dailyBudgetPence: 4000,
      maxToolCalls: 6,
      handoffOnFailure: false,
      replyStyle: { tone: 'formal' },
    });
  });
});
