import { describe, expect, it } from 'vitest';
import {
  AGENT_VERSION_COPY,
  type AgentSnapshotInput,
  agentVersionLabel,
  copyOfName,
  describeJevRule,
  diffAgentSnapshots,
  diffText,
  duplicateAgentSchema,
  readAgentSnapshot,
  restoreAgentVersionSchema,
  sameAgentSnapshot,
  type TextDiffPart,
} from './agent-version';
import { DEFAULT_REPLY_STYLE } from './reply-style';

const llm = (patch: Partial<AgentSnapshotInput & { kind: 'llm' }> = {}): AgentSnapshotInput => ({
  kind: 'llm',
  name: 'Front desk',
  purpose: 'Answers guests.',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'You are Front desk.\nBe kind.\n',
  temperature: 0.3,
  maxTokens: 2000,
  dailyBudgetPence: 1000,
  replyStyle: { ...DEFAULT_REPLY_STYLE },
  contracts: [{ id: 'ctr_1', name: 'guest.issue.report' }],
  knowledge: [{ id: 'ks_1', name: 'House rules' }],
  subscribes: ['guest.message.received'],
  ...patch,
});

const jev = (rules: unknown): AgentSnapshotInput => ({
  kind: 'jev',
  name: 'Rules',
  purpose: 'Rules.',
  rules,
  contracts: [],
  knowledge: [],
  subscribes: ['guest.message.received'],
});

const read = (input: AgentSnapshotInput) => {
  const snapshot = readAgentSnapshot(input);
  if (!snapshot) throw new Error('snapshot did not parse');
  return snapshot;
};

/** Joins the parts as `[-removed-]` and `{+added+}` for readable assertions. */
const marked = (parts: TextDiffPart[]) =>
  parts
    .map((p) => (p.op === 'same' ? p.text : p.op === 'added' ? `{+${p.text}+}` : `[-${p.text}-]`))
    .join('');

describe('readAgentSnapshot', () => {
  it('reads both kinds and fills a stored reply style the way an agent reads it', () => {
    const snapshot = read(llm({ replyStyle: {} }));
    expect(snapshot.kind).toBe('llm');
    if (snapshot.kind !== 'llm') throw new Error('kind');
    expect(snapshot.replyStyle).toEqual(DEFAULT_REPLY_STYLE);
    const rules = read(jev({ rules: [], otherwise: null }));
    expect(rules).toMatchObject({ kind: 'jev', rules: { rules: [], otherwise: null } });
  });

  it('reads anything else as null, never as a crash', () => {
    expect(readAgentSnapshot(null)).toBeNull();
    expect(readAgentSnapshot({ kind: 'robot' })).toBeNull();
    expect(readAgentSnapshot({ kind: 'llm', name: 'x' })).toBeNull();
  });

  it('keeps settings it does not know, so a newer setting still shows in a diff', () => {
    const snapshot = read({ ...llm(), voiceProfileId: 'vp_1' } as AgentSnapshotInput);
    expect((snapshot as Record<string, unknown>).voiceProfileId).toBe('vp_1');
  });
});

describe('sameAgentSnapshot', () => {
  it('ignores the order of lists, renamed sources and a style stored as defaults', () => {
    const a = read(
      llm({
        subscribes: ['b.event.one', 'a.event.two'],
        knowledge: [
          { id: 'ks_2', name: 'Two' },
          { id: 'ks_1', name: 'One' },
        ],
        replyStyle: {},
      }),
    );
    const b = read(
      llm({
        subscribes: ['a.event.two', 'b.event.one'],
        knowledge: [
          { id: 'ks_1', name: 'One, renamed' },
          { id: 'ks_2', name: 'Two' },
        ],
      }),
    );
    expect(sameAgentSnapshot(a, b)).toBe(true);
  });

  it('sees any change to a setting', () => {
    expect(sameAgentSnapshot(read(llm()), read(llm({ temperature: 0.4 })))).toBe(false);
    expect(sameAgentSnapshot(read(llm()), read(llm({ systemPrompt: 'Other' })))).toBe(false);
    expect(sameAgentSnapshot(read(llm()), read(llm({ contracts: [] })))).toBe(false);
  });
});

describe('diffText', () => {
  it('returns one unchanged part for equal text', () => {
    expect(diffText('Same text\n', 'Same text\n')).toEqual([{ op: 'same', text: 'Same text\n' }]);
    expect(diffText('', '')).toEqual([]);
  });

  it('marks changed words inside a changed line and keeps the other lines', () => {
    const parts = diffText(
      'You are Front desk.\nBe kind.\nAnswer briefly.\n',
      'You are Front desk.\nBe kind and warm.\nAnswer briefly.\n',
    );
    expect(marked(parts)).toBe(
      'You are Front desk.\nBe [-kind.-]{+kind and warm.+}\nAnswer briefly.\n',
    );
  });

  it('shows added and removed lines', () => {
    expect(marked(diffText('One\nTwo\n', 'One\nTwo\nThree\n'))).toBe('One\nTwo\n{+Three\n+}');
    expect(marked(diffText('One\nTwo\nThree\n', 'One\nThree\n'))).toBe('One\n[-Two\n-]Three\n');
    expect(marked(diffText('', 'New prompt'))).toBe('{+New prompt+}');
  });

  it('rebuilds both texts from its parts', () => {
    const before = 'a b c\nd e f\ng h i\n'.repeat(30);
    const after = `${before.replace('e f', 'x').replace('g h i\n', '')}tail`;
    const parts = diffText(before, after);
    expect(
      parts
        .filter((p) => p.op !== 'added')
        .map((p) => p.text)
        .join(''),
    ).toBe(before);
    expect(
      parts
        .filter((p) => p.op !== 'removed')
        .map((p) => p.text)
        .join(''),
    ).toBe(after);
  });

  it('stays fast on a 20,000 character prompt that changed everywhere', () => {
    const before = Array.from({ length: 2000 }, (_, i) => `line ${i} alpha`).join('\n');
    const after = Array.from({ length: 2000 }, (_, i) => `row ${i * 7} beta`).join('\n');
    const started = performance.now();
    const parts = diffText(before, after);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(
      parts
        .filter((p) => p.op !== 'added')
        .map((p) => p.text)
        .join(''),
    ).toBe(before);
  });
});

describe('diffAgentSnapshots', () => {
  it('lists each changed setting with readable values, the prompt as a text diff', () => {
    const entries = diffAgentSnapshots(
      read(llm()),
      read(
        llm({
          model: 'claude-opus-5-5',
          temperature: 0.5,
          dailyBudgetPence: 2500,
          systemPrompt: 'You are Front desk.\nBe warm.\n',
          replyStyle: { ...DEFAULT_REPLY_STYLE, tone: 'formal' },
          contracts: [{ id: 'ctr_2', name: 'booking.amend' }],
          subscribes: ['guest.message.received', 'booking.created'],
        }),
      ),
    );
    expect(entries.map((e) => e.key)).toEqual([
      'model',
      'systemPrompt',
      'temperature',
      'dailyBudgetPence',
      'replyStyle.tone',
      'contracts',
      'subscribes',
    ]);
    expect(entries[0]).toEqual({
      kind: 'value',
      key: 'model',
      label: 'Model',
      before: 'claude-sonnet-5-5',
      after: 'claude-opus-5-5',
    });
    const prompt = entries[1];
    if (prompt?.kind !== 'text') throw new Error('prompt is a text diff');
    expect(marked(prompt.parts)).toBe('You are Front desk.\nBe [-kind.-]{+warm.+}\n');
    expect(entries[3]).toMatchObject({ before: '£10.00', after: '£25.00' });
    expect(entries[4]).toMatchObject({ label: 'Tone', before: 'Friendly', after: 'Formal' });
    expect(entries[5]).toEqual({
      kind: 'list',
      key: 'contracts',
      label: 'Contracts it may call',
      added: ['booking.amend'],
      removed: ['guest.issue.report'],
    });
    expect(entries[6]).toMatchObject({ added: ['booking.created'], removed: [] });
  });

  it('returns nothing for the same configuration', () => {
    expect(diffAgentSnapshots(read(llm()), read(llm({ replyStyle: {} })))).toEqual([]);
  });

  it('describes rules added, removed, changed and moved by their position and name', () => {
    const rule = (id: string, name: string, text: string) => ({
      id,
      name,
      event: 'guest.message.received',
      match: 'all',
      conditions: [{ field: 'message', op: 'contains', value: id, ignoreCase: true }],
      action: { kind: 'reply', text },
    });
    const before = jev({
      rules: [rule('a', 'Wi-fi', 'Code 1'), rule('b', 'Parking', 'Bay 2'), rule('c', 'Old', 'x')],
      otherwise: null,
    });
    const after = jev({
      rules: [rule('b', 'Parking', 'Bay 2'), rule('a', 'Wi-fi', 'Code 9'), rule('d', 'New', 'y')],
      otherwise: { kind: 'nothing' },
    });
    const [entry] = diffAgentSnapshots(read(before), read(after));
    if (entry?.kind !== 'rules') throw new Error('rules entry');
    expect(entry.changes.map((c) => [c.change, c.label])).toEqual([
      ['changed', 'Rule 2 (Wi-fi)'],
      ['added', 'Rule 3 (New)'],
      ['removed', 'Rule 3 (Old)'],
      ['added', 'Otherwise'],
    ]);
    expect(entry.changes[0]?.before).toContain('reply “Code 1”');
    expect(entry.changes[0]?.after).toContain('reply “Code 9”');
    expect(entry.changes[0]?.from).toBe(1);
    expect(entry.changes[3]?.after).toBe('Do nothing');
  });

  it('marks a rule that only moved', () => {
    const rule = (id: string) => ({
      id,
      name: id.toUpperCase(),
      match: 'all',
      conditions: [],
      action: { kind: 'nothing' },
    });
    const [entry] = diffAgentSnapshots(
      read(jev({ rules: [rule('a'), rule('b'), rule('c')], otherwise: null })),
      read(jev({ rules: [rule('c'), rule('a'), rule('b')], otherwise: null })),
    );
    if (entry?.kind !== 'rules') throw new Error('rules entry');
    expect(entry.changes).toEqual([
      expect.objectContaining({ change: 'moved', label: 'Rule 1 (C)', from: 3, to: 1 }),
    ]);
  });

  it('shows a setting it does not know as JSON', () => {
    const before = read({ ...llm(), voiceProfileId: 'vp_1' } as AgentSnapshotInput);
    const after = read({ ...llm(), voiceProfileId: 'vp_2' } as AgentSnapshotInput);
    expect(diffAgentSnapshots(before, after)).toEqual([
      {
        kind: 'value',
        key: 'voiceProfileId',
        label: 'voiceProfileId',
        before: '"vp_1"',
        after: '"vp_2"',
      },
    ]);
  });
});

describe('describeJevRule', () => {
  it('reads like a sentence and never runs long', () => {
    expect(
      describeJevRule({
        id: 'r',
        name: 'Fault',
        event: 'guest.message.received',
        match: 'any',
        conditions: [
          { field: 'message', op: 'contains', value: 'heating', ignoreCase: true },
          { field: 'priority', op: 'in', value: ['high', 'urgent'] },
          { field: 'unit', op: 'exists' },
        ],
        action: { kind: 'contract', contract: 'guest.issue.report', fields: { unit: 'x', a: '' } },
      }),
    ).toBe(
      'When guest.message.received and any of: message contains “heating” (any case); priority is one of “high”, “urgent”; unit has a value. Then call guest.issue.report with unit, a.',
    );
    const long = describeJevRule({
      id: 'r',
      name: 'Long',
      match: 'all',
      conditions: [],
      action: { kind: 'reply', text: 'x'.repeat(2000) },
    });
    expect(long.length).toBeLessThan(400);
    expect(long.startsWith('When any event it listens to. Then reply “')).toBe(true);
  });
});

describe('agentVersionLabel', () => {
  it('names what made each version', () => {
    expect(agentVersionLabel({ change: 'created', restoredFrom: null, sourceName: null })).toBe(
      'Created',
    );
    expect(agentVersionLabel({ change: 'restored', restoredFrom: 3, sourceName: null })).toBe(
      'Restored from version 3',
    );
    expect(
      agentVersionLabel({ change: 'duplicated', restoredFrom: null, sourceName: 'Front desk' }),
    ).toBe('Duplicated from Front desk');
    expect(agentVersionLabel({ change: 'initial', restoredFrom: null, sourceName: null })).toBe(
      AGENT_VERSION_COPY.changeLabels.initial,
    );
  });
});

describe('inputs', () => {
  it('names a copy within the name limit', () => {
    expect(copyOfName('Front desk')).toBe('Copy of Front desk');
    expect(copyOfName('Front desk', 2)).toBe('Copy of Front desk (2)');
    expect(copyOfName('x'.repeat(80), 12)).toHaveLength(80);
  });

  it('parses a restore and a duplicate, with an optional trimmed note', () => {
    expect(
      restoreAgentVersionSchema.parse({
        version: 2,
        expectedUpdatedAt: '2026-12-08T10:00:00.000Z',
        note: '  Back to the calmer prompt  ',
      }),
    ).toMatchObject({ version: 2, note: 'Back to the calmer prompt' });
    expect(
      restoreAgentVersionSchema.parse({ version: 2, expectedUpdatedAt: 'x', note: '   ' }).note,
    ).toBeUndefined();
    expect(
      restoreAgentVersionSchema.safeParse({ version: 0, expectedUpdatedAt: 'x' }).success,
    ).toBe(false);
    expect(
      duplicateAgentSchema.parse({
        name: ' Copy of Front desk ',
        copyKnowledge: true,
        copyContracts: false,
        copySubscriptions: true,
      }),
    ).toMatchObject({ name: 'Copy of Front desk', copyContracts: false });
    expect(
      duplicateAgentSchema.safeParse({
        name: 'ab',
        copyKnowledge: true,
        copyContracts: true,
        copySubscriptions: true,
      }).success,
    ).toBe(false);
  });
});
