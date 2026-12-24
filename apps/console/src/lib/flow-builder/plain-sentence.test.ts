import { describe, expect, it } from 'vitest';
import {
  plainSentence,
  portWord,
  type SentencePart,
  templateParts,
  valueLabel,
} from './plain-sentence';
import type { BuilderContext, BuilderNode } from './registry';

const text = (parts: readonly SentencePart[]) =>
  parts.map((p) => ('text' in p ? p.text : `[${p.value}]`)).join('');

const node = (type: string, cfg: Record<string, unknown>, id = 'n2'): BuilderNode =>
  ({ id, type, name: 'Step', x: 0, y: 0, cfg }) as BuilderNode;

const context = (nodes: BuilderNode[] = []): BuilderContext =>
  ({
    draft: { nodes, edges: [], trigger: { kind: 'event', name: '' }, settings: {} },
    agents: [{ id: 'ag_1', name: 'Severity agent' }],
  }) as unknown as BuilderContext;

describe('valueLabel (D-306)', () => {
  it('names a template path by its last part, in words', () => {
    expect(valueLabel('event.data.guest_phone')).toBe('Guest phone');
    expect(valueLabel('steps["Classify severity"].decision')).toBe('Decision');
    expect(valueLabel('event.data.unitNumber')).toBe('Unit number');
    expect(valueLabel('event.data.items.0')).toBe('Items');
  });
});

describe('templateParts', () => {
  it('turns templates into value chips and keeps the text around them', () => {
    expect(
      text(templateParts('New {{ steps.Classify.decision }} fault in {{event.data.unit}}')),
    ).toBe('New [Decision] fault in [Unit]');
    expect(templateParts('{{ event.data.phone }}')).toEqual([
      { value: 'Phone', raw: '{{ event.data.phone }}' },
    ]);
  });
});

describe('plainSentence', () => {
  it('says what a message step sends, and to whom, without template syntax', () => {
    const sentence = plainSentence(
      node('message', {
        channel: 'sms',
        to: '{{ event.data.phone }}',
        template: 'Hi {{ event.data.first_name }}',
      }),
      context(),
    );
    expect(text(sentence)).toBe('Texts [Phone]: “Hi [First name]”');
    expect(text(sentence)).not.toContain('{{');
  });

  it('describes an agent step with its choices', () => {
    expect(
      text(
        plainSentence(
          node('agent', { agentId: 'ag_1', decisions: ['urgent', 'standard', 'cosmetic'] }),
          context(),
        ),
      ),
    ).toBe('Asks [Severity agent] to choose urgent, standard or cosmetic');
    expect(text(plainSentence(node('agent', { agentId: 'ag_x' }), context()))).toBe(
      'Choose an agent',
    );
  });

  it('reads a condition as a question about a value', () => {
    const agent = node('agent', {}, 'n1');
    agent.name = 'Classify severity';
    expect(
      text(
        plainSentence(
          node('condition', { stepNodeId: 'n1', field: 'decision', op: 'eq', value: 'urgent' }),
          context([agent]),
        ),
      ),
    ).toBe('If [Decision] is [urgent]');
    expect(text(plainSentence(node('condition', {}), context()))).toBe('Choose what to check');
  });

  it('covers records, delays, approvals and hand-offs in words', () => {
    expect(
      text(
        plainSentence(
          node('record', { op: 'create', object: 'work_order', connector: 'pms' }),
          context(),
        ),
      ),
    ).toBe('Creates a work order in [PMS]');
    expect(text(plainSentence(node('delay', { duration: '15m' }), context()))).toMatch(/^Waits /);
    expect(text(plainSentence(node('approval', { role: 'admin', sla: '1h' }), context()))).toMatch(
      /^Asks an admin to approve, within /,
    );
    expect(
      text(
        plainSentence(
          node('approval', {
            role: 'approver',
            sla: '4h',
            fields: [
              { key: 'amount', label: 'Amount', type: 'number' },
              { key: 'guestEmail', label: 'Email to the guest', type: 'longtext' },
            ],
          }),
          context(),
        ),
      ),
    ).toMatch(/^Asks an approver to check amount and email to the guest and approve, within /);
    expect(text(plainSentence(node('handoff', {}), context()))).toBe(
      'Hands the conversation to a person',
    );
  });

  it('says what a Jev decision asks (D-309)', () => {
    const q = (name: string, instructions?: string) => ({ name, type: 'noul', instructions });
    expect(
      text(
        plainSentence(node('jev', { questions: [q('is_urgent', 'Is this urgent?')] }), context()),
      ),
    ).toBe('Asks Jev: Is this urgent?');
    expect(
      text(plainSentence(node('jev', { questions: [q('a'), q('b'), q('c')] }), context())),
    ).toBe('Asks Jev 3 questions');
    expect(
      text(
        plainSentence(
          node('jev', { questions: [q('late', 'Is {{ event.data.message }} about check-out?')] }),
          context(),
        ),
      ),
    ).toBe('Asks Jev: Is [Message] about check-out?');
    expect(text(plainSentence(node('jev', {}), context()))).toBe('Choose what to ask Jev');
  });

  it('shows a web address by its host only', () => {
    expect(
      text(
        plainSentence(
          node('http', { method: 'POST', url: 'https://api.example.com/v1/{{ event.data.id }}' }),
          context(),
        ),
      ),
    ).toBe('Calls [api.example.com]');
  });
});

describe('portWord', () => {
  it('says Yes and No for condition branches', () => {
    expect(portWord('true')).toBe('Yes');
    expect(portWord('false')).toBe('No');
    expect(portWord('approved')).toBe('Approved');
  });

  it("names a Jev decision's ports, an option by its own name (D-309)", () => {
    expect(portWord('yes')).toBe('Yes');
    expect(portWord('no')).toBe('No');
    expect(portWord('other')).toBe('Other');
    expect(portWord('choice:late_checkout')).toBe('late_checkout');
  });
});
