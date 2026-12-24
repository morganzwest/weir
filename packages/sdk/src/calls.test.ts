// Run flow and For each in code (D-244 to D-247): the `called()` trigger, `step.runFlow`,
// `step.forEach` with the `item` reference, and the Code view generating them so the code builds
// the same definition again.

import { runInNewContext } from 'node:vm';
import { flowDefinitionSchema, validateFlow } from '@weir/schemas';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateSdkCode } from './codegen';
import type { FlowDefinition } from './definition';
import { called, event, flow } from './flow';
import * as sdk from './index';

const CHILD = 'flw_01kbqz3t5ee8j9w0r5w1y2z3a4';

function run(code: string): FlowDefinition {
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as { default?: sdk.Flow } };
  runInNewContext(js, { require: () => sdk, module, exports: module.exports });
  if (!module.exports.default) throw new Error('no default export');
  return module.exports.default.toDefinition();
}

const strip = (def: { nodes: { x: number; y: number }[] }) =>
  def.nodes.map(({ x: _x, y: _y, ...rest }) => rest);

const parent = () =>
  flow(
    { name: 'Check every unit', trigger: event('building.inspection.requested') },
    ({ event: e, item, step }) => {
      const owner = step.runFlow('Tell the owner', {
        flowId: CHILD,
        input: { unitId: e.data.unitId },
        mode: 'detach',
      });
      step.forEach('Check units', {
        items: e.data.units,
        flowId: CHILD,
        input: { unitId: item.id, note: `Started by ${owner.runId}` },
        concurrency: 3,
        onItemFailure: 'continue',
      });
    },
  );

describe('called() trigger (D-245)', () => {
  it('builds a Called by a flow trigger with input fields', () => {
    const def = flow(
      {
        name: 'Unit check',
        trigger: called('flow.unit_check', {
          fields: [{ name: 'unitId', type: 'string', required: true }],
        }),
      },
      ({ event: e, step }) => {
        step.emit('Done', { event: 'unit.checked', data: { id: e.data.unitId } });
      },
    ).toDefinition();
    expect(flowDefinitionSchema.safeParse(def).success).toBe(true);
    expect(validateFlow(def).errors).toEqual([]);
    expect(def.trigger).toEqual({
      kind: 'flow',
      name: 'flow.unit_check',
      fields: [{ name: 'unitId', type: 'string', required: true }],
    });
    expect(def.nodes[0]?.name).toBe('Called by a flow: flow.unit_check');
  });

  it('leaves fields out when there are none', () => {
    const def = flow({ name: 'Bare', trigger: called('flow.bare') }, ({ step }) => {
      step.emit('Done', { event: 'bare.done' });
    }).toDefinition();
    expect(def.trigger).toEqual({ kind: 'flow', name: 'flow.bare' });
  });
});

describe('step.runFlow and step.forEach (D-244, D-247)', () => {
  it('writes subflow and foreach steps whose inputs read the item', () => {
    const def = parent().toDefinition();
    expect(flowDefinitionSchema.safeParse(def).success).toBe(true);
    expect(validateFlow(def).errors).toEqual([]);
    expect(strip(def).slice(1)).toEqual([
      {
        id: 'n2',
        type: 'subflow',
        name: 'Tell the owner',
        cfg: { flowId: CHILD, input: { unitId: '{{ event.data.unitId }}' }, mode: 'detach' },
      },
      {
        id: 'n3',
        type: 'foreach',
        name: 'Check units',
        cfg: {
          items: '{{ event.data.units }}',
          flowId: CHILD,
          input: {
            unitId: '{{ item.id }}',
            note: 'Started by {{ steps["Tell the owner"].runId }}',
          },
          concurrency: 3,
          onItemFailure: 'continue',
        },
      },
    ]);
  });
});

describe('Code view (D-244 to D-247)', () => {
  it('generates runFlow, forEach and called() that build the same definition', () => {
    const def = parent().toDefinition();
    const code = generateSdkCode(def, {
      name: 'Check every unit',
      flowNames: { [CHILD]: 'Unit check' },
    });
    expect(code).toContain('step.runFlow("Tell the owner", {');
    expect(code).toContain('step.forEach("Check units", {');
    expect(code).toContain(`flowId: "${CHILD}", // Unit check`);
    expect(code).toContain('unitId: item.id');
    expect(code).toContain('({ event, item, step })');
    expect(strip(run(code))).toEqual(strip(def));

    const child = flow(
      {
        name: 'Unit check',
        trigger: called('flow.unit_check', {
          fields: [{ name: 'unitId', type: 'string', required: true, description: '' }],
        }),
      },
      ({ step }) => {
        step.emit('Done', { event: 'unit.checked' });
      },
    ).toDefinition();
    const childCode = generateSdkCode(child, { name: 'Unit check' });
    expect(childCode).toContain('import { flow, called } from "@weirlabs/sdk";');
    expect(childCode).toContain('trigger: called("flow.unit_check", {');
    expect(run(childCode).trigger).toEqual(child.trigger);
  });
});
