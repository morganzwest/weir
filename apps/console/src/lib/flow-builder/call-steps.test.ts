// Run flow and For each in the builder (D-244 to D-249): the inspector forms and their cfg, the
// flows a step may call, the inputs it shows, the "Called by a flow" trigger, the New flow option
// and the value picker's "Each item" source.

import { blankFlowDraft, type FlowDraft } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { EMPTY_CATALOG, type InspectorCatalog } from './inspector-catalog';
import {
  CALL_INPUT_PREFIX,
  callInputs,
  callTargetOptions,
  cfgFromForm,
  emitListeners,
  formFromCfg,
  stepFieldErrors,
  triggerForKind,
} from './inspector-forms';
import { emptyNewFlowForm, newFlowDraft, newFlowErrors, previewSummary } from './new-flow';
import { nodeTypes } from './registry';
import { pickerGroups, valueSchemaContext } from './value-picker';

const SELF = 'flw_01jf8z3k5m6n7p8q9r0s1t2v01';
const CALLED = 'flw_01jf8z3k5m6n7p8q9r0s1t2v02';
const CONTRACT_FLOW = 'flw_01jf8z3k5m6n7p8q9r0s1t2v03';
const EVENT_FLOW = 'flw_01jf8z3k5m6n7p8q9r0s1t2v04';

const catalog: InspectorCatalog = {
  ...EMPTY_CATALOG,
  flowId: SELF,
  flowName: 'Nightly checks',
  flows: [
    {
      id: SELF,
      name: 'Nightly checks',
      status: 'active',
      triggerName: 'flow.nightly_checks',
      triggerKind: 'flow',
      published: true,
      inputs: [],
    },
    {
      id: CALLED,
      name: 'Unit check',
      status: 'active',
      triggerName: 'flow.unit_check',
      triggerKind: 'flow',
      published: true,
      inputs: [
        { name: 'unitId', type: 'string', required: true, description: 'The unit' },
        { name: 'nights', type: 'number', required: false, description: '' },
      ],
    },
    {
      id: CONTRACT_FLOW,
      name: 'Refund',
      status: 'paused',
      triggerName: 'refund.request',
      triggerKind: 'contract',
      published: true,
      inputs: [{ name: 'amount', type: 'number', required: true, description: '' }],
    },
    {
      id: EVENT_FLOW,
      name: 'Late checkout',
      status: 'active',
      triggerName: 'flow.unit_check',
      triggerKind: 'event',
      published: true,
      inputs: null,
    },
  ],
};

describe('Run flow and For each forms (D-244, D-247)', () => {
  it('round-trips a Run flow cfg, leaving defaults out', () => {
    const cfg = { flowId: CALLED, input: { unitId: '{{ event.data.unit }}' } };
    const form = formFromCfg('subflow', cfg);
    expect(form).toMatchObject({ flowId: CALLED, mode: 'wait', onFailure: 'fail' });
    expect(form[`${CALL_INPUT_PREFIX}unitId`]).toBe('{{ event.data.unit }}');
    expect(cfgFromForm('subflow', form, cfg)).toEqual(cfg);
    expect(
      cfgFromForm('subflow', { ...form, mode: 'detach', [`${CALL_INPUT_PREFIX}unitId`]: '' }, cfg),
    ).toEqual({ flowId: CALLED, mode: 'detach' });
  });

  it('round-trips a For each cfg and puts input errors on their own field', () => {
    const cfg = {
      items: '{{ event.data.units }}',
      flowId: CALLED,
      input: { unitId: '{{ item.id }}' },
      concurrency: 3,
      onItemFailure: 'continue',
    };
    const form = formFromCfg('foreach', cfg);
    expect(form).toMatchObject({ concurrency: '3', maxItems: '', onItemFailure: 'continue' });
    expect(cfgFromForm('foreach', form, cfg)).toEqual(cfg);
    expect(
      stepFieldErrors('foreach', { ...cfg, items: 'units', input: { unitId: '{{ nope.x }}' } }),
    ).toMatchObject({
      items: expect.any(String),
      [`${CALL_INPUT_PREFIX}unitId`]: expect.any(String),
    });
    expect(stepFieldErrors('foreach', { ...cfg, concurrency: 50 })).toHaveProperty('concurrency');
  });

  it('offers flows that can be called, never the flow itself, and names the summary', () => {
    expect(callTargetOptions(catalog, '')).toEqual([
      { value: CALLED, label: 'Unit check' },
      { value: CONTRACT_FLOW, label: 'Refund (paused)' },
    ]);
    expect(callTargetOptions(catalog, EVENT_FLOW).at(-1)).toEqual({
      value: EVENT_FLOW,
      label: 'Late checkout',
    });
    const context = { draft: blankFlowDraft({ kind: 'event', name: 'x.y' }), agents: [], catalog };
    const step = (cfg: Record<string, unknown>) =>
      ({ id: 'n2', type: 'subflow', name: 'Run', x: 0, y: 0, cfg }) as never;
    expect(nodeTypes.resolve('subflow').summary(step({ flowId: CALLED }), context)).toBe(
      'Unit check',
    );
    expect(nodeTypes.resolve('subflow').summary(step({ flowId: '' }), context)).toBe('No flow yet');
  });

  it('shows one input per field of the called flow, then inputs it no longer takes', () => {
    const inputs = callInputs({ input: { unitId: 'x', old: 'y' } }, catalog.flows[1]);
    expect(inputs.map((i) => [i.name, i.label, i.required, i.known])).toEqual([
      ['unitId', 'Unit id', true, true],
      ['nights', 'Nights', false, true],
      ['old', 'Old', false, false],
    ]);
  });
});

describe('"Called by a flow" trigger (D-245)', () => {
  it('names the call events after the flow and keeps the fields while the kind stays', () => {
    const current = formFromCfg('trigger', { kind: 'event', name: 'x.y' });
    const { values, nodeName } = triggerForKind('flow', current, catalog);
    expect(values).toMatchObject({ kind: 'flow', name: 'flow.nightly_checks' });
    expect(nodeName).toBe('Called by a flow: flow.nightly_checks');
    const fields = [{ name: 'unitId', type: 'string', required: true, description: '' }];
    expect(cfgFromForm('trigger', values, { fields })).toEqual({
      kind: 'flow',
      name: 'flow.nightly_checks',
      fields,
    });
    expect(cfgFromForm('trigger', { ...values, kind: 'event' }, { fields })).not.toHaveProperty(
      'fields',
    );
  });

  it('is never listed as listening to an emitted event', () => {
    expect(emitListeners(catalog, 'flow.unit_check').flows).toEqual([catalog.flows[3]]);
  });

  it('can be chosen in New flow, named after the flow', () => {
    const form = { ...emptyNewFlowForm(false), kind: 'flow' as const, name: 'Unit check' };
    expect(newFlowErrors(form)).toEqual({});
    expect(newFlowDraft(form, null).trigger).toEqual({ kind: 'flow', name: 'flow.unit_check' });
    expect(previewSummary(form, 'Europe/London')).toBe(
      'Runs when a Run flow or For each step of another flow starts it.',
    );
  });
});

describe('value picker (D-245, D-247)', () => {
  const draft: FlowDraft = {
    ...blankFlowDraft({
      kind: 'flow',
      name: 'flow.nightly_checks',
      fields: [{ name: 'units', type: 'list', required: true, description: '' }],
    }),
  };
  draft.nodes = [
    ...draft.nodes,
    { id: 'n2', type: 'foreach', name: 'Each unit', x: 0, y: 0, cfg: { flowId: CALLED } },
  ];
  draft.edges = [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }];

  it('types the trigger from its fields and the inputs from the called flow', () => {
    const ctx = valueSchemaContext(draft, catalog);
    expect(ctx.triggerFields?.map((f) => f.name)).toEqual(['units']);
    expect(ctx.calledFlowFields?.(CALLED)?.map((f) => f.name)).toEqual(['unitId', 'nights']);
  });

  it('offers Each item only when the setting may read it', () => {
    const ctx = valueSchemaContext(draft, catalog);
    expect(pickerGroups(draft, 'n2', 'text', ctx, { item: true }).item).toHaveLength(1);
    expect(pickerGroups(draft, 'n2', 'text', ctx).item).toEqual([]);
    const lists = pickerGroups(draft, 'n2', 'list', ctx).trigger[0];
    expect(lists?.fits).toBe(1);
  });
});
