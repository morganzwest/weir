// Value picker sources and types (T5.3, D-153): type compatibility, upstream steps, field
// extraction from contracts and JSON Schemas, and reference resolution.

import { describe, expect, it } from 'vitest';
import type { FlowDraft } from './flow';
import { blankFlowDraft } from './flow-storage';
import {
  chipLabel,
  fieldLabel,
  fieldsFromContract,
  fieldsFromJsonSchema,
  misfitReason,
  resolveReference,
  settingTypeOf,
  templateReferenceProblems,
  templateSettings,
  upstreamSteps,
  valueFits,
  valueSources,
} from './flow-values';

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
const edge = (from: string, to: string, port: FlowDraft['edges'][number]['port'] = 'out') => ({
  id: `${from}-${to}-${port}`,
  from,
  to,
  port,
});

/**
 * n1 (trigger) -> a (agent) -> c (condition) -true-> t (emit), -false-> f (emit); x is unconnected.
 */
function branching(): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: 'billing.refund.request' });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      node('a', 'agent', 'Refund agent', {
        agentId: '',
        instruction: 'Decide.',
        decisions: ['approve', 'decline'],
        outputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
      }),
      node('c', 'condition', 'Approved?', {}),
      node('t', 'emit', 'Pay', { event: 'billing.refund.paid', data: {} }),
      node('f', 'emit', 'Decline', { event: 'billing.refund.declined', data: {} }),
      node('x', 'code', 'Loose', { source: 'return 1' }),
    ],
    edges: [edge('n1', 'a'), edge('a', 'c'), edge('c', 't', 'true'), edge('c', 'f', 'false')],
  };
}

const REFUND_FIELDS = [
  { name: 'reservationId', type: 'string' },
  { name: 'amount', type: 'number' },
  { name: 'currency', type: 'enum', options: ['GBP', 'EUR'] },
  { name: 'requestedAt', type: 'string', format: 'date-time' },
];

describe('valueFits', () => {
  it('lets free text take any scalar but no object or list', () => {
    for (const type of ['text', 'number', 'integer', 'boolean', 'datetime', 'enum'] as const) {
      expect(valueFits(type, 'text')).toBe('fits');
    }
    expect(valueFits('object', 'text')).toBe('no');
    expect(valueFits('array', 'text')).toBe('no');
  });

  it('lets an integer fill a number, not the other way round', () => {
    expect(valueFits('integer', 'number')).toBe('fits');
    expect(valueFits('number', 'number')).toBe('fits');
    expect(valueFits('number', 'integer')).toBe('no');
    expect(valueFits('text', 'number')).toBe('no');
  });

  it('keeps booleans, dates and choices to their own type; json takes anything', () => {
    expect(valueFits('boolean', 'boolean')).toBe('fits');
    expect(valueFits('text', 'boolean')).toBe('no');
    expect(valueFits('date', 'datetime')).toBe('no');
    expect(valueFits('datetime', 'datetime')).toBe('fits');
    expect(valueFits('enum', 'enum')).toBe('fits');
    expect(valueFits('object', 'json')).toBe('fits');
  });

  it('never refuses a value of unknown type', () => {
    expect(valueFits('unknown', 'integer')).toBe('unknown');
  });

  it('explains a misfit in plain words', () => {
    expect(misfitReason('text', 'number')).toBe("Text can't go into a number field");
  });
});

describe('upstreamSteps', () => {
  it('lists only ancestors: never downstream steps, other branches or loose steps', () => {
    const draft = branching();
    expect(upstreamSteps(draft, 't').map((n) => n.id)).toEqual(['a', 'c']);
    expect(upstreamSteps(draft, 'a').map((n) => n.id)).toEqual([]);
    expect(upstreamSteps(draft, 'x')).toEqual([]);
  });

  it('offers the trigger, the upstream steps and the run as sources', () => {
    const sources = valueSources(branching(), 'f');
    expect(sources.map((s) => `${s.group}:${s.id}`)).toEqual([
      'trigger:trigger',
      'steps:a',
      'steps:c',
      'run:run',
    ]);
  });
});

describe('field extraction', () => {
  it('reads contract fields with their types under a prefix', () => {
    const fields = fieldsFromContract(REFUND_FIELDS, ['data'], 'Data');
    expect(fields.map((f) => [f.segments.join('.'), f.label, f.type])).toEqual([
      ['data.reservationId', 'Data › Reservation ID', 'text'],
      ['data.amount', 'Data › Amount', 'number'],
      ['data.currency', 'Data › Currency', 'enum'],
      ['data.requestedAt', 'Data › Requested at', 'datetime'],
    ]);
    expect(fields[2]?.options).toEqual(['GBP', 'EUR']);
  });

  it('reads nested JSON Schema properties, integers, formats and examples', () => {
    const fields = fieldsFromJsonSchema({
      type: 'object',
      properties: {
        nights: { type: 'integer', examples: [3] },
        guest: {
          type: 'object',
          properties: { arrival: { type: 'string', format: 'date' } },
        },
        tags: { type: 'array' },
      },
    });
    expect(fields.map((f) => [f.segments.join('.'), f.label, f.type])).toEqual([
      ['nights', 'Nights', 'integer'],
      ['guest', 'Guest', 'object'],
      ['guest.arrival', 'Guest › Arrival', 'date'],
      ['tags', 'Tags', 'array'],
    ]);
    expect(fields[0]?.example).toBe(3);
  });

  it('describes each step type output (agent decisions and output schema)', () => {
    const [, agent] = valueSources(branching(), 'c');
    expect(agent?.fields.map((f) => `${f.segments.join('.')}:${f.type}`)).toEqual([
      'decision:enum',
      'reason:text',
      'text:text',
      'amount:number',
    ]);
    expect(agent?.fields[0]?.options).toEqual(['approve', 'decline']);
  });

  it('humanises keys and labels chips', () => {
    expect(fieldLabel('guest_name')).toBe('Guest name');
    expect(fieldLabel('workOrderId')).toBe('Work order ID');
    expect(chipLabel({ root: 'event', segments: ['data', 'amount'] })).toBe(
      'Trigger › Data › Amount',
    );
    expect(chipLabel({ root: 'steps', segments: ['Refund agent', 'amount'] })).toBe(
      'Refund agent › Amount',
    );
  });
});

describe('template settings and references', () => {
  it('types emit data from the emitted contract and other settings as text or json', () => {
    const emit = node('e', 'emit', 'Pay', {
      event: 'billing.refund.request',
      data: { amount: '{{ event.data.amount }}', note: 'x' },
    });
    const ctx = { contractFields: () => REFUND_FIELDS };
    expect(templateSettings(emit, ctx).map((s) => `${s.key}:${s.type}`)).toEqual([
      'data.amount:number',
      'data.note:json',
    ]);
    expect(settingTypeOf(node('h', 'http', 'Call', {}), 'body')).toBe('json');
    expect(settingTypeOf(node('h', 'http', 'Call', {}), 'url')).toBe('text');
  });

  it('resolves undeclared output as unknown rather than missing', () => {
    const draft = branching();
    draft.edges.push(edge('t', 'x'));
    const loose = resolveReference(draft, 'x', { root: 'steps', segments: ['Refund agent', 'zz'] });
    expect(loose.kind).toBe('field_missing');
    const trigger = resolveReference(draft, 'x', { root: 'event', segments: ['data', 'any'] });
    expect(trigger).toMatchObject({ kind: 'ok', type: 'unknown' });
  });

  it('reports nothing for a sound flow', () => {
    const draft = branching();
    (draft.nodes[3] as Node).cfg = {
      event: 'billing.refund.paid',
      data: { amount: '{{ steps["Refund agent"].amount }}', run: '{{ run.id }}' },
    };
    expect(templateReferenceProblems(draft)).toEqual([]);
  });
});

describe('approval values (D-314)', () => {
  function withApproval(): FlowDraft {
    const draft = branching();
    return {
      ...draft,
      nodes: [
        ...draft.nodes,
        node('ap', 'approval', 'Refund approval', {
          title: 'Refund {{ steps["Refund agent"].amount }}',
          details: '{{ steps["Refund agent"].nope }}',
          role: 'approver',
          sla: 'PT4H',
          fields: [
            {
              key: 'amount',
              label: 'Amount',
              type: 'number',
              value: '{{ steps["Refund agent"].amount }}',
            },
            { key: 'guestEmail', label: 'Email to the guest', type: 'longtext' },
          ],
        }),
        node('m', 'message', 'Email the guest', {
          channel: 'email',
          to: 'guest@example.com',
          template:
            '{{ steps["Refund approval"].values.guestEmail }} {{ steps["Refund approval"].values.missing }}',
        }),
      ],
      edges: [...draft.edges, edge('a', 'ap'), edge('ap', 'm', 'approved')],
    };
  }

  it('offers each field as values.<key>, typed', () => {
    const sources = valueSources(withApproval(), 'm');
    const approval = sources.find((s) => s.name === 'Refund approval');
    const paths = approval?.fields.map((f) => `${f.segments.join('.')}:${f.type}`);
    expect(paths).toEqual(
      expect.arrayContaining([
        'values:object',
        'values.amount:number',
        'values.guestEmail:text',
        'edited:array',
      ]),
    );
  });

  it('checks details, field values and reads of values like other templates', () => {
    const problems = templateReferenceProblems(withApproval());
    expect(problems.map((p) => `${p.nodeId}:${p.setting}:${p.code}`)).toEqual(
      expect.arrayContaining([
        'ap:details:template_field_missing',
        'm:template:template_field_missing',
      ]),
    );
    expect(problems.some((p) => p.setting === 'fields.0.value')).toBe(false);
    expect(
      templateSettings(withApproval().nodes.find((n) => n.id === 'ap') as Node).map((s) => s.key),
    ).toEqual(['title', 'details', 'fields.0.value']);
  });
});
