// Run flow and For each in the flow definition, the value picker and validateFlow (D-244 to
// D-249): config schemas, the "Called by a flow" trigger, the `item` root, output shapes, setting
// types and the context rules about the called flow.

import { describe, expect, it } from 'vitest';
import {
  type FlowDraft,
  flowDefinitionSchema,
  flowTriggerSchema,
  foreachConfigSchema,
  isSinglePlaceholder,
  subflowConfigSchema,
} from './flow';
import { blankFlowDraft } from './flow-storage';
import { parseTemplate } from './flow-template';
import {
  FLOW_VALIDATION_COPY,
  type FlowValidationCalledFlow,
  type FlowValidationContext,
  flowTriggerInputFields,
  validateFlow,
} from './flow-validate';
import {
  chipLabel,
  settingTypeOf,
  stepOutputShape,
  templateReferenceProblems,
  templateSettings,
  valueFits,
  valueSources,
} from './flow-values';

const tid = (prefix: string, n = 0) =>
  `${prefix}_01jf8z3k5m6n7p8q9r0s1t2v${String(n).padStart(2, '0')}`;

const SELF = tid('flw', 1);
const CALLED = tid('flw', 2);
const CONTRACT = tid('ctr');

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

function flow(
  steps: Node[],
  trigger: FlowDraft['trigger'] = { kind: 'event', name: 'guest.checkout.late_request' },
): FlowDraft {
  const blank = blankFlowDraft(trigger);
  const ids = ['n1', ...steps.map((s) => s.id)];
  return {
    ...blank,
    nodes: [...blank.nodes, ...steps],
    edges: ids.slice(1).map((id, i) => ({
      id: `${ids[i]}-${id}-out`,
      from: ids[i] as string,
      to: id,
      port: 'out' as const,
    })),
  };
}

const called = (over: Partial<FlowValidationCalledFlow> = {}): FlowValidationCalledFlow => ({
  name: 'Unit check',
  status: 'active',
  published: true,
  triggerKind: 'flow',
  fields: [
    { name: 'unitId', type: 'string', required: true },
    { name: 'nights', type: 'number' },
  ],
  ...over,
});

function context(over: Partial<FlowValidationContext> = {}): FlowValidationContext {
  return {
    approvalTier: 'high',
    agents: new Map(),
    contractsById: new Map(),
    contractsByName: new Map(),
    knowledgeSourceIds: new Set(),
    webhookEvents: new Set(),
    flows: new Map([[CALLED, called()]]),
    flowId: SELF,
    ...over,
  };
}

const RUN = { flowId: CALLED, input: { unitId: '{{ event.data.unit }}' } };
const EACH = {
  items: '{{ event.data.units }}',
  flowId: CALLED,
  input: { unitId: '{{ item.id }}' },
};

const codes = (draft: unknown, ctx?: FlowValidationContext) =>
  validateFlow(draft, ctx).issues.map((i) => `${i.severity}:${i.code}:${i.path ?? ''}`);

describe('Run flow and For each configs (D-244, D-247)', () => {
  it('accepts a call with options, and needs a flow', () => {
    expect(
      subflowConfigSchema.safeParse({ ...RUN, mode: 'detach', onFailure: 'continue' }).success,
    ).toBe(true);
    expect(subflowConfigSchema.safeParse({ flowId: '' }).success).toBe(false);
    expect(subflowConfigSchema.safeParse({ flowId: 'ctr_x' }).success).toBe(false);
  });

  it('takes a list as one placeholder, and lets only For each inputs read item', () => {
    expect(foreachConfigSchema.safeParse({ ...EACH, concurrency: 20, maxItems: 100 }).success).toBe(
      true,
    );
    expect(
      foreachConfigSchema.safeParse({ ...EACH, items: 'units: {{ event.data.units }}' }).success,
    ).toBe(false);
    expect(foreachConfigSchema.safeParse({ ...EACH, items: '' }).success).toBe(false);
    expect(foreachConfigSchema.safeParse({ ...EACH, concurrency: 21 }).success).toBe(false);
    expect(foreachConfigSchema.safeParse({ ...EACH, maxItems: 101 }).success).toBe(false);
    expect(subflowConfigSchema.safeParse({ ...RUN, input: { unitId: '{{ item }}' } }).success).toBe(
      false,
    );
    expect(isSinglePlaceholder(' {{ steps["Find"].rows }} ')).toBe(true);
    expect(isSinglePlaceholder('{{ a.b }} and {{ c }}')).toBe(false);
    expect(parseTemplate('{{ item.id }}').ok).toBe(false);
  });

  it('codes a missing flow and a list that is not one value', () => {
    const draft = flow([
      node('c', 'subflow', 'Run', { flowId: '' }),
      node('e', 'foreach', 'Each', { ...EACH, items: 'a {{ event.data.units }}' }),
    ]);
    expect(codes(draft)).toEqual(
      expect.arrayContaining([
        'error:call_flow_missing:nodes.1.cfg.flowId',
        'error:foreach_items:nodes.2.cfg.items',
      ]),
    );
  });
});

describe('"Called by a flow" trigger (D-245)', () => {
  const trigger: FlowDraft['trigger'] = {
    kind: 'flow',
    name: 'flow.unit_check',
    fields: [{ name: 'unitId', type: 'string', required: true }],
  };

  it('takes input fields, which only a flow trigger may have', () => {
    const parsed = flowTriggerSchema.parse(trigger);
    expect(parsed.fields).toEqual([
      { name: 'unitId', type: 'string', required: true, description: '' },
    ]);
    expect(flowTriggerSchema.safeParse({ ...trigger, kind: 'event' }).success).toBe(false);
    expect(flowTriggerSchema.safeParse({ kind: 'flow', name: 'flow.unit_check' }).success).toBe(
      true,
    );
  });

  it('types the event data from its fields, and only them', () => {
    const draft = flow(
      [
        node('e', 'emit', 'Send', {
          event: 'unit.checked',
          data: { id: '{{ event.data.unitId }}' },
        }),
      ],
      trigger,
    );
    expect(validateFlow(draft).ok).toBe(true);
    const wrong = flow(
      [node('e', 'emit', 'Send', { event: 'unit.checked', data: { id: '{{ event.data.unit }}' } })],
      trigger,
    );
    expect(codes(wrong)).toContain('error:template_field_missing:nodes.1.cfg.data.id');
    expect(flowTriggerInputFields({ kind: 'flow' })).toEqual([]);
    expect(flowTriggerInputFields({ kind: 'event' })).toBeUndefined();
  });

  it('a definition keeps the trigger node and the trigger in step', () => {
    const draft = flow([node('e', 'code', 'Work', { source: 'x' })], trigger);
    expect(flowDefinitionSchema.safeParse(draft).success).toBe(true);
    const changed = {
      ...draft,
      trigger: { ...trigger, fields: [{ name: 'other', type: 'number' }] },
    };
    expect(codes(changed)).toContain('error:trigger_mismatch:nodes.0.cfg');
  });
});

describe('values of Run flow and For each (D-153, D-244, D-247)', () => {
  it('declares the step outputs', () => {
    const waited = stepOutputShape(node('c', 'subflow', 'Run', RUN));
    expect(waited.fields.map((f) => f.segments.join('.'))).toEqual([
      'runId',
      'status',
      'output',
      'error',
    ]);
    expect(waited.open).toEqual([['output']]);
    const detached = stepOutputShape(node('c', 'subflow', 'Run', { ...RUN, mode: 'detach' }));
    expect(detached.fields.map((f) => f.segments.join('.'))).toEqual(['runId', 'status']);
    const each = stepOutputShape(node('e', 'foreach', 'Each', EACH));
    expect(each.fields.map((f) => `${f.segments.join('.')}:${f.type}`)).toEqual([
      'items:array',
      'total:integer',
      'completed:integer',
      'failed:integer',
    ]);
  });

  it('types inputs by the called flow and the list as a list', () => {
    const ctx = {
      calledFlowFields: () => [
        { name: 'unitId', type: 'string' },
        { name: 'nights', type: 'number' },
      ],
    };
    const each = node('e', 'foreach', 'Each', { ...EACH, input: { nights: '{{ item.n }}' } });
    expect(settingTypeOf(each, 'items', ctx)).toBe('list');
    expect(settingTypeOf(each, 'input.nights', ctx)).toBe('number');
    expect(settingTypeOf(each, 'input.unknown', ctx)).toBe('json');
    expect(templateSettings(each, ctx)).toEqual([
      { key: 'items', label: 'List', type: 'list', value: '{{ event.data.units }}' },
      {
        key: 'input.nights',
        label: 'Input nights',
        type: 'number',
        value: '{{ item.n }}',
        item: true,
      },
    ]);
    expect(valueFits('array', 'list')).toBe('fits');
    expect(valueFits('text', 'list')).toBe('no');
  });

  it('offers "Each item" only to For each inputs', () => {
    const draft = flow([node('e', 'foreach', 'Each', EACH)]);
    expect(valueSources(draft, 'e', {}, { item: true }).map((s) => s.id)).toEqual([
      'item',
      'trigger',
      'run',
    ]);
    expect(valueSources(draft, 'e').map((s) => s.id)).toEqual(['trigger', 'run']);
    expect(chipLabel({ root: 'item', segments: ['id'] })).toBe('Each item › ID');
  });

  it('checks references: item paths are open, a list must be a list', () => {
    const draft = flow([
      node('c', 'code', 'Find', { source: 'x' }),
      node('r', 'subflow', 'Run', RUN),
      node('e', 'foreach', 'Each', { ...EACH, items: '{{ steps["Run"].status }}' }),
    ]);
    const problems = templateReferenceProblems(draft);
    expect(problems.map((p) => `${p.code}:${p.setting}`)).toEqual(['template_type_mismatch:items']);
  });

  it('lets a typed input read the whole item, which the picker offers', () => {
    const ctx = { calledFlowFields: () => [{ name: 'unitId', type: 'string' }] };
    const draft = flow([
      node('e', 'foreach', 'Each', { ...EACH, input: { unitId: '{{ item }}' } }),
    ]);
    expect(templateReferenceProblems(draft, ctx)).toEqual([]);
    const [item] = valueSources(draft, 'e', ctx, { item: true });
    expect(item?.fields.map((f) => f.segments)).toEqual([[]]);
  });
});

describe('validateFlow: the called flow (D-245, D-248)', () => {
  it('passes a sound call', () => {
    const draft = flow([node('c', 'subflow', 'Run', RUN), node('e', 'foreach', 'Each', EACH)]);
    expect(codes(draft, context())).toEqual([]);
  });

  it('refuses a flow that runs itself, a missing flow, and one that cannot be called', () => {
    expect(codes(flow([node('c', 'subflow', 'Run', { ...RUN, flowId: SELF })]), context())).toEqual(
      ['error:call_self:nodes.1.cfg.flowId'],
    );
    expect(codes(flow([node('c', 'subflow', 'Run', RUN)]), context({ flows: new Map() }))).toEqual([
      'error:call_flow_not_found:nodes.1.cfg.flowId',
    ]);
    const byEvent = context({ flows: new Map([[CALLED, called({ triggerKind: 'event' })]]) });
    const result = validateFlow(flow([node('c', 'subflow', 'Run', RUN)]), byEvent);
    expect(result.errors.map((i) => i.message)).toEqual([
      FLOW_VALIDATION_COPY.callNotCallable('Unit check'),
    ]);
  });

  it('refuses an unpublished flow and warns about a paused one', () => {
    const draft = flow([node('c', 'subflow', 'Run', RUN)]);
    expect(
      codes(draft, context({ flows: new Map([[CALLED, called({ published: false })]]) })),
    ).toEqual(['error:call_unpublished:nodes.1.cfg.flowId']);
    expect(
      codes(draft, context({ flows: new Map([[CALLED, called({ status: 'paused' })]]) })),
    ).toEqual(['warning:call_flow_paused:nodes.1.cfg.flowId']);
  });

  it('needs every required input and refuses inputs the flow does not take', () => {
    const draft = flow([
      node('c', 'subflow', 'Run', { flowId: CALLED, input: { nights: '2', colour: 'red' } }),
    ]);
    expect(codes(draft, context())).toEqual([
      'error:call_input_missing:nodes.1.cfg.input.unitId',
      'error:call_input_unknown:nodes.1.cfg.input.colour',
    ]);
  });

  it('types inputs against the called flow', () => {
    const draft = flow(
      [
        node('c', 'subflow', 'Run', {
          flowId: CALLED,
          input: { unitId: 'U', nights: '{{ event.data.when }}' },
        }),
      ],
      { kind: 'flow', name: 'flow.parent', fields: [{ name: 'when', type: 'boolean' }] },
    );
    expect(codes(draft, context())).toEqual([
      'error:template_type_mismatch:nodes.1.cfg.input.nights',
    ]);
  });

  it('counts a call before an approval as a side effect of a high-risk contract (FR-34)', () => {
    const draft = flow([node('c', 'subflow', 'Run', RUN)], {
      kind: 'contract',
      name: 'billing.refund.request',
      contractId: CONTRACT,
    });
    const ctx = context({
      contractsById: new Map([
        [
          CONTRACT,
          { name: 'billing.refund.request', risk: 'high', status: 'active', requiredFields: [] },
        ],
      ]),
    });
    expect(codes(draft, ctx)).toContain('error:approval_required:nodes.1');
  });
});
