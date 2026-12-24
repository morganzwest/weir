import { AGENT_COPY, DEFAULT_REPLY_STYLE, REPLY_STYLE_COPY, VOICE_COPY } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  accessChanges,
  agentChangedSince,
  configFromAgent,
  configFromDraft,
  draftInput,
  initialNewAgentValues,
  newlyGrantedHighRisk,
  sameConfig,
  validateConfig,
  validateNewAgent,
} from './form';

const agent = {
  id: 'ag_1',
  workspaceId: 'ws_1',
  name: 'Guest Experience',
  purpose: 'Front line.',
  provider: 'anthropic' as const,
  model: 'claude-sonnet-5-5',
  systemPrompt: 'You are kind.',
  temperature: 0.3,
  maxTokens: 4000,
  dailyBudgetPence: 4000,
  replyStyle: DEFAULT_REPLY_STYLE,
  voice: null,
  voiceOverrides: {},
  maxToolCalls: 3,
  handoffOnFailure: true,
  status: 'active' as const,
  contracts: [{ id: 'ctr_a', name: 'guest.checkin.request' }],
  knowledgeSourceIds: [],
  subscribes: ['guest.message.received'],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

describe('New agent form (agents-pages §1)', () => {
  const base = {
    ...initialNewAgentValues({ provider: 'openai', model: 'gpt-5' }),
    name: 'Housekeeping',
  };

  it('starts with £10 and the first connected model', () => {
    expect(initialNewAgentValues(null)).toMatchObject({ budget: '10', model: null, listensTo: '' });
  });

  it('builds the service input with pence, an optional event and the ticked contracts', () => {
    const result = validateNewAgent({
      ...base,
      purpose: '  Rooms. ',
      budget: '12.5',
      listensTo: ' guest.message.received ',
      contractIds: ['ctr_a'],
    });
    expect(result).toEqual({
      ok: true,
      input: {
        name: 'Housekeeping',
        provider: 'openai',
        model: 'gpt-5',
        purpose: 'Rooms.',
        dailyBudgetPence: 1250,
        subscribes: ['guest.message.received'],
        contractIds: ['ctr_a'],
      },
    });
  });

  it('reports the first failure in the prototype order', () => {
    expect(validateNewAgent({ ...base, name: 'ab', model: null })).toEqual({
      ok: false,
      errors: { name: AGENT_COPY.nameShort },
    });
    expect(validateNewAgent({ ...base, model: null })).toEqual({
      ok: false,
      errors: { model: AGENT_COPY.modelMissing },
    });
    expect(validateNewAgent({ ...base, listensTo: 'Guest Message' })).toEqual({
      ok: false,
      errors: { listensTo: AGENT_COPY.listensTo },
    });
    expect(validateNewAgent({ ...base, budget: '0.5' })).toEqual({
      ok: false,
      errors: { budget: AGENT_COPY.budget },
    });
  });
});

describe('Configuration form (agents-pages §2.4)', () => {
  it('round-trips an agent', () => {
    const values = configFromAgent(agent);
    expect(values).toMatchObject({ budget: '40', maxTokens: '4000', temperature: 0.3 });
    expect(validateConfig(values, agent.updatedAt)).toEqual({
      ok: true,
      input: {
        expectedUpdatedAt: agent.updatedAt,
        name: 'Guest Experience',
        purpose: 'Front line.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are kind.',
        temperature: 0.3,
        maxTokens: 4000,
        dailyBudgetPence: 4000,
        voiceId: null,
        replyStyle: DEFAULT_REPLY_STYLE,
        maxToolCalls: 3,
        handoffOnFailure: true,
      },
    });
    expect(validateConfig({ ...values, handoffOnFailure: false }, agent.updatedAt)).toMatchObject({
      ok: true,
      input: { handoffOnFailure: false },
    });
  });

  it('saves the tool calls per turn between 1 and 8 (D-267)', () => {
    const values = configFromAgent(agent);
    expect(values.maxToolCalls).toBe('3');
    expect(validateConfig({ ...values, maxToolCalls: '8' }, 'x')).toMatchObject({
      ok: true,
      input: { maxToolCalls: 8 },
    });
    for (const maxToolCalls of ['0', '9', '2.5', '']) {
      expect(validateConfig({ ...values, maxToolCalls }, 'x')).toMatchObject({
        ok: false,
        errors: { maxToolCalls: AGENT_COPY.maxToolCalls },
      });
    }
  });

  it('saves how the agent replies, and checks its text (D-222)', () => {
    const values = configFromAgent(agent);
    const style = {
      ...DEFAULT_REPLY_STYLE,
      tone: 'formal' as const,
      length: 'short' as const,
      format: 'email' as const,
      signOff: '  The Arvel team ',
      instructions: 'Offer a taxi.',
    };
    expect(validateConfig({ ...values, replyStyle: style }, 'x')).toMatchObject({
      ok: true,
      input: { replyStyle: { ...style, signOff: 'The Arvel team' } },
    });
    expect(
      validateConfig({ ...values, replyStyle: { ...style, signOff: 'x'.repeat(101) } }, 'x'),
    ).toMatchObject({ ok: false, errors: { signOff: REPLY_STYLE_COPY.signOffLong } });
  });

  it('saves only the settings that differ from the voice, and refuses a voice that is gone (D-230)', () => {
    const voice = {
      id: 'voice_1',
      name: 'House voice',
      style: { ...DEFAULT_REPLY_STYLE, tone: 'warm' as const, language: 'da' as const },
    };
    const values = { ...configFromAgent(agent), voiceId: voice.id };
    const style = { ...voice.style, length: 'short' as const };
    const result = validateConfig({ ...values, replyStyle: style }, 'x', [voice]);
    expect(result).toMatchObject({
      ok: true,
      input: { voiceId: 'voice_1', voiceOverrides: { length: 'short' } },
    });
    expect(result.ok && 'replyStyle' in result.input).toBe(false);
    expect(validateConfig({ ...values, replyStyle: style }, 'x', [])).toMatchObject({
      ok: false,
      errors: { voiceId: VOICE_COPY.unknown },
    });
  });

  it('sees a change to the agent’s voice as a change, though updated_at is the same (D-230)', () => {
    const onVoice = {
      ...agent,
      voice: { id: 'voice_1', name: 'House voice' },
      replyStyle: { ...DEFAULT_REPLY_STYLE, tone: 'warm' as const },
    };
    expect(agentChangedSince({ ...onVoice }, onVoice)).toBe(false);
    expect(
      agentChangedSince(
        { ...onVoice, replyStyle: { ...onVoice.replyStyle, tone: 'formal' as const } },
        onVoice,
      ),
    ).toBe(true);
    expect(agentChangedSince({ ...onVoice, updatedAt: '2026-12-02T00:00:00.000Z' }, onVoice)).toBe(
      true,
    );
  });

  it('checks the D-231 lists under their own fields, and ignores blank lines', () => {
    const values = configFromAgent(agent);
    const many = Array.from({ length: 21 }, (_, i) => `word ${i}`);
    expect(
      validateConfig(
        { ...values, replyStyle: { ...DEFAULT_REPLY_STYLE, wordsToAvoid: many } },
        'x',
      ),
    ).toMatchObject({ ok: false, errors: { wordsToAvoid: REPLY_STYLE_COPY.wordsMany } });
    expect(
      validateConfig(
        { ...values, replyStyle: { ...DEFAULT_REPLY_STYLE, examples: ['x'.repeat(501)] } },
        'x',
      ),
    ).toMatchObject({ ok: false, errors: { examples: REPLY_STYLE_COPY.exampleLong } });
    const typing = {
      ...values,
      replyStyle: { ...DEFAULT_REPLY_STYLE, wordsToUse: ['lovely', ''] },
    };
    expect(
      sameConfig(typing, {
        ...values,
        replyStyle: { ...DEFAULT_REPLY_STYLE, wordsToUse: ['lovely'] },
      }),
    ).toBe(true);
    expect(sameConfig(typing, values)).toBe(false);
  });

  it('shows the field errors', () => {
    const values = configFromAgent(agent);
    expect(validateConfig({ ...values, name: 'x' }, '')).toMatchObject({
      errors: { name: AGENT_COPY.nameShort },
    });
    expect(validateConfig({ ...values, maxTokens: '100' }, '')).toMatchObject({
      errors: { maxTokens: AGENT_COPY.maxTokens },
    });
    expect(validateConfig({ ...values, maxTokens: '2.5' }, '')).toMatchObject({
      errors: { maxTokens: AGENT_COPY.maxTokens },
    });
    expect(validateConfig({ ...values, budget: '' }, '')).toMatchObject({
      errors: { budget: AGENT_COPY.budget },
    });
  });
});

describe('Drafts (D-322)', () => {
  const settings = {
    name: agent.name,
    purpose: agent.purpose,
    provider: agent.provider,
    model: 'claude-opus-5-5',
    systemPrompt: 'Be brief.',
    temperature: 0.5,
    maxTokens: 2000,
    dailyBudgetPence: 1250,
    voice: null,
    voiceOverrides: {},
    replyStyle: DEFAULT_REPLY_STYLE,
    maxToolCalls: 2,
    handoffOnFailure: false,
  };

  it('fills the form from the draft', () => {
    expect(configFromDraft({ settings })).toEqual({
      ...configFromAgent(agent),
      model: { provider: 'anthropic', model: 'claude-opus-5-5' },
      systemPrompt: 'Be brief.',
      temperature: 0.5,
      maxTokens: '2000',
      budget: '12.5',
      maxToolCalls: '2',
      handoffOnFailure: false,
    });
  });

  it('sends the checked values as a draft, without the agent copy or a note', () => {
    const checked = validateConfig(configFromDraft({ settings }), agent.updatedAt);
    if (!checked.ok) throw new Error('invalid');
    const input = draftInput({ ...checked.input, note: 'Why' }, '2026-12-09T10:00:00.000Z');
    expect(input).toMatchObject({
      systemPrompt: 'Be brief.',
      expectedDraftUpdatedAt: '2026-12-09T10:00:00.000Z',
    });
    expect(input).not.toHaveProperty('expectedUpdatedAt');
    expect(input).not.toHaveProperty('note');
  });
});

describe('Access tab (agents-pages §2.5)', () => {
  const contracts = [
    { id: 'ctr_a', name: 'guest.checkin.request', risk: 'low' as const },
    { id: 'ctr_b', name: 'billing.refund.create', risk: 'high' as const },
    { id: 'ctr_c', name: 'booking.amend', risk: 'high' as const },
  ];

  it('names only high-risk contracts that are newly granted', () => {
    expect(newlyGrantedHighRisk(['ctr_c'], ['ctr_a', 'ctr_b', 'ctr_c'], contracts)).toEqual([
      'billing.refund.create',
    ]);
    expect(newlyGrantedHighRisk(['ctr_b'], ['ctr_b'], contracts)).toEqual([]);
  });

  it('knows when anything changed', () => {
    const saved = { contractIds: ['ctr_a'], knowledgeSourceIds: [], subscribes: ['a.b'] };
    expect(accessChanges(saved, { ...saved })).toBe(false);
    expect(accessChanges(saved, { ...saved, contractIds: [] })).toBe(true);
    expect(accessChanges(saved, { ...saved, subscribes: ['a.b', 'c.d'] })).toBe(true);
  });
});
