import { describe, expect, it } from 'vitest';
import {
  agentDraftChanges,
  agentDraftFields,
  agentDraftLedgerPayload,
  discardAgentDraftSchema,
  publishAgentDraftSchema,
  saveAgentDraftSchema,
  withLiveAccess,
} from './agent-draft';
import { type AgentSnapshotInput, type LlmAgentSnapshot, readAgentSnapshot } from './agent-version';
import { DEFAULT_REPLY_STYLE } from './reply-style';

const llm = (patch: Partial<AgentSnapshotInput & { kind: 'llm' }> = {}): LlmAgentSnapshot => {
  const snapshot = readAgentSnapshot({
    kind: 'llm',
    name: 'Front desk',
    purpose: 'Answers guests.',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    systemPrompt: 'You are Front desk.',
    temperature: 0.3,
    maxTokens: 2000,
    dailyBudgetPence: 1000,
    maxToolCalls: 3,
    handoffOnFailure: true,
    replyStyle: { ...DEFAULT_REPLY_STYLE },
    contracts: [{ id: 'ctr_1', name: 'guest.issue.report' }],
    knowledge: [{ id: 'ks_1', name: 'House rules' }],
    subscribes: ['guest.message.received'],
    ...patch,
  });
  if (snapshot?.kind !== 'llm') throw new Error('snapshot did not parse');
  return snapshot;
};

const form = {
  name: 'Front desk',
  purpose: 'Answers guests.',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'You are Front desk.',
  temperature: 0.3,
  maxTokens: 2000,
  dailyBudgetPence: 1000,
};

describe('withLiveAccess', () => {
  it('keeps the draft settings and takes knowledge, grants and subscriptions from live', () => {
    const live = llm({ knowledge: [{ id: 'ks_2', name: 'Manual' }], contracts: [] });
    const draft = llm({ systemPrompt: 'Be brief.' });
    const merged = withLiveAccess(draft, live);
    expect(merged.systemPrompt).toBe('Be brief.');
    expect(merged.knowledge).toEqual([{ id: 'ks_2', name: 'Manual' }]);
    expect(merged.contracts).toEqual([]);
  });
});

describe('agentDraftFields', () => {
  it('names the settings a draft changes and nothing for access it cannot change', () => {
    const live = llm();
    const draft = llm({
      systemPrompt: 'Be brief.',
      temperature: 0.5,
      knowledge: [],
      replyStyle: { ...DEFAULT_REPLY_STYLE, tone: 'formal' },
    });
    expect(agentDraftFields(live, draft)).toEqual([
      'systemPrompt',
      'temperature',
      'replyStyle.tone',
    ]);
  });

  it('is empty when the draft is the live configuration', () => {
    expect(agentDraftChanges(llm(), llm())).toEqual([]);
  });
});

describe('agentDraftLedgerPayload', () => {
  it('carries versions and field names only', () => {
    expect(
      agentDraftLedgerPayload({ baseVersion: 4, fields: ['systemPrompt'], version: 5 }),
    ).toEqual({ baseVersion: 4, fields: ['systemPrompt'], version: 5 });
    expect(agentDraftLedgerPayload({ baseVersion: null, fields: [] })).toEqual({
      baseVersion: null,
      fields: [],
    });
  });
});

describe('draft inputs', () => {
  it('takes the Configuration tab values with the draft it started from', () => {
    expect(saveAgentDraftSchema.parse({ ...form, expectedDraftUpdatedAt: null }).model).toBe(
      'claude-sonnet-5-5',
    );
    expect(
      saveAgentDraftSchema.safeParse({
        ...form,
        expectedDraftUpdatedAt: null,
        expectedUpdatedAt: 'x',
      }).success,
    ).toBe(false);
    expect(saveAgentDraftSchema.safeParse(form).success).toBe(false);
  });

  it('needs the draft time to publish or discard', () => {
    expect(publishAgentDraftSchema.parse({ expectedDraftUpdatedAt: 't', note: '  ' })).toEqual({
      expectedDraftUpdatedAt: 't',
    });
    expect(discardAgentDraftSchema.safeParse({}).success).toBe(false);
  });
});
