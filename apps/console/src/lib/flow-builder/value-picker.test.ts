// The value picker's model (T5.3, D-153): source order, field split, search, counts, samples and
// what a delete breaks.

import { blankFlowDraft, type FlowDraft } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { EMPTY_CATALOG, type InspectorCatalog } from './inspector-catalog';
import {
  fitCountLabel,
  jevOutputFields,
  pickerGroups,
  referencesBrokenByDelete,
  sampleText,
  searchValues,
  splitFields,
  valueSchemaContext,
} from './value-picker';

const CONTRACT = 'ctr_01jq0000000000000000000000';

const catalog: InspectorCatalog = {
  ...EMPTY_CATALOG,
  contracts: [
    {
      id: CONTRACT,
      name: 'billing.refund.request',
      title: 'Refund',
      version: 1,
      risk: 'low',
      status: 'active',
      agentNames: [],
      fields: [
        { name: 'reservationId', type: 'string', required: true, description: '' },
        { name: 'amount', type: 'number', required: true, description: '' },
      ],
    },
  ],
  samples: { a: { decision: 'approve', amount: 42.5 } },
};

type Node = FlowDraft['nodes'][number];
const node = (
  id: string,
  type: Node['type'],
  name: string,
  cfg: Record<string, unknown>,
): Node => ({
  id,
  type,
  name,
  x: 0,
  y: 0,
  cfg,
});

/** Trigger -> message m -> agent a -> emit e (the emit reads the agent's amount). */
function draft(): FlowDraft {
  const blank = blankFlowDraft({
    kind: 'contract',
    name: 'billing.refund.request',
    contractId: CONTRACT,
  });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      node('m', 'message', 'Tell guest', { channel: 'sms', to: 'x', template: 'Hi' }),
      node('a', 'agent', 'Refund agent', {
        agentId: '',
        instruction: 'Decide.',
        decisions: ['approve', 'decline'],
        outputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
      }),
      node('e', 'emit', 'Pay', {
        event: 'billing.refund.request',
        data: { amount: '{{ steps["Refund agent"].amount }}' },
      }),
    ],
    edges: [
      { id: 'n1-m-out', from: 'n1', to: 'm', port: 'out' },
      { id: 'm-a-out', from: 'm', to: 'a', port: 'out' },
      { id: 'a-e-out', from: 'a', to: 'e', port: 'out' },
    ],
  };
}

describe('value picker model', () => {
  const d = draft();
  const ctx = valueSchemaContext(d, catalog);

  it('lists earlier steps with more fitting fields first', () => {
    const groups = pickerGroups(d, 'e', 'number', ctx);
    // Data › Amount, plus the envelope's hop and contract version (whole numbers).
    expect(groups.trigger[0]?.fits).toBe(3);
    expect(groups.steps.map((s) => `${s.source.name}:${s.fits}`)).toEqual([
      'Refund agent:1',
      'Tell guest:0',
    ]);
    expect(groups.run.map((s) => s.source.id)).toEqual(['run']);
  });

  it('splits a source into fitting and other fields', () => {
    const agent = pickerGroups(d, 'e', 'number', ctx).steps[0]?.source;
    if (!agent) throw new Error('no agent source');
    const split = splitFields(agent, 'number');
    expect(split.fits.map((f) => f.label)).toEqual(['Amount']);
    expect(split.other.map((f) => f.label)).toEqual(['Decision', 'Reason', 'Reply text']);
    expect(sampleText(catalog, agent, split.fits[0] as never)).toBe('42.5');
  });

  it('searches every source, fitting values first', () => {
    const hits = searchValues(pickerGroups(d, 'e', 'number', ctx), 'amount', 'number');
    expect(hits.map((h) => `${h.source.name}:${h.field.label}:${h.fit}`)).toEqual([
      'Contract: billing.refund.request:Data › Amount:fits',
      'Refund agent:Amount:fits',
    ]);
    expect(searchValues(pickerGroups(d, 'e', 'number', ctx), 'reservation', 'number')[0]?.fit).toBe(
      'no',
    );
  });

  it('counts fitting fields in words', () => {
    expect(fitCountLabel(3, 'number')).toBe('3 numbers');
    expect(fitCountLabel(1, 'number')).toBe('1 number');
    expect(fitCountLabel(0, 'number')).toBe('no numbers');
    expect(fitCountLabel(4, 'text')).toBe('4 values');
  });

  it('reports the values a delete breaks, and nothing for an unused step', () => {
    expect(referencesBrokenByDelete(d, 'a', ctx)).toEqual({ count: 1, nodeIds: ['e'] });
    expect(referencesBrokenByDelete(d, 'm', ctx)).toEqual({ count: 0, nodeIds: [] });
  });
});

describe('Jev decision outputs (D-309)', () => {
  const jevCfg = {
    state: '{{ event.data }}',
    questions: [
      { name: 'is_urgent', type: 'noul' },
      { name: 'kind', type: 'choice', criteria: { repair: 'Broken', clean: 'Dirty' } },
      { name: 'mood', type: 'score', criteria: ['Calm', 'Cross'] },
      { name: 'Bad name', type: 'noul' },
    ],
  };

  it('types each answer, its confidence and the model', () => {
    const fields = jevOutputFields(jevCfg);
    expect(fields.map((f) => [f.segments.join('.'), f.type])).toEqual([
      ['answers.is_urgent.noul', 'number'],
      ['answers.is_urgent.confidence', 'number'],
      ['answers.kind.choice', 'enum'],
      ['answers.kind.confidence', 'number'],
      ['answers.mood.score', 'integer'],
      ['answers.mood.confidence', 'number'],
      ['model', 'text'],
      ['usage.tokensIn', 'integer'],
      ['usage.tokensOut', 'integer'],
      ['usage.costMicroPence', 'integer'],
    ]);
    expect(fields[2]?.options).toEqual(['repair', 'clean']);
  });

  it('offers them to a later step', () => {
    const d = draft();
    const withJev: FlowDraft = {
      ...d,
      nodes: [...d.nodes, node('j', 'jev', 'Triage', jevCfg)],
      edges: [
        ...d.edges.filter((e) => e.id !== 'a-e-out'),
        { id: 'a-j-out', from: 'a', to: 'j', port: 'out' },
        { id: 'j-e-out', from: 'j', to: 'e', port: 'out' },
      ],
    };
    const groups = pickerGroups(withJev, 'e', 'number', valueSchemaContext(withJev, catalog));
    const triage = groups.steps.find((s) => s.source.id === 'j');
    expect(triage?.source.fields.map((f) => f.segments.join('.'))).toContain(
      'answers.is_urgent.noul',
    );
    expect(triage?.source.open).toEqual([]);
    // Probability, score, three confidences and three usage counts fit a number.
    expect(triage?.fits).toBe(8);
  });
});
