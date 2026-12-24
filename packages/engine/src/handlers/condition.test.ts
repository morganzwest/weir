// Condition step handler (T2.7, FR-61, §6.3 condition, Appendix A build#8, D-107).

import type { FlowNode, FlowNodeOf } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { definitionOf, runContext, stepDeps } from '../test/handler-context';
import { CONDITION_COPY, conditionHandler } from './condition';

const agentNode: FlowNode = {
  id: 'n4',
  type: 'code',
  name: 'Apply early check-in policy',
  x: 0,
  y: 0,
  cfg: { source: 'export default () => ({})' },
};

function conditionNode(cfg: Partial<FlowNodeOf<'condition'>['cfg']> = {}): FlowNodeOf<'condition'> {
  return {
    id: 'n5',
    type: 'condition',
    name: 'Approved free?',
    x: 0,
    y: 0,
    cfg: { stepNodeId: 'n4', field: 'decision', op: 'eq', value: 'approve_free', ...cfg },
  };
}

function contextWith(output: unknown | undefined, node = conditionNode()) {
  return runContext({
    definition: definitionOf([agentNode, node]),
    steps: output === undefined ? {} : { 'Apply early check-in policy': output },
  });
}

async function evaluate(output: unknown, cfg: Partial<FlowNodeOf<'condition'>['cfg']> = {}) {
  const node = conditionNode(cfg);
  return conditionHandler.run(node, contextWith(output, node), stepDeps());
}

describe('condition step (FR-61)', () => {
  it('leaves through true when the upstream field equals the value', async () => {
    const outcome = await evaluate({ decision: 'approve_free' });
    expect(outcome).toEqual({
      kind: 'completed',
      port: 'true',
      output: { value: 'approve_free', op: 'eq', expected: 'approve_free', result: true },
      input: {
        step: 'Apply early check-in policy',
        field: 'decision',
        op: 'eq',
        value: 'approve_free',
      },
      logs: [{ level: 'info', msg: CONDITION_COPY.result(true) }],
    });
  });

  it('leaves through false otherwise', async () => {
    const outcome = await evaluate({ decision: 'needs_review' });
    expect(outcome).toMatchObject({ kind: 'completed', port: 'false', output: { result: false } });
  });

  it('supports neq and in, comparing numbers and booleans by their JSON text', async () => {
    expect(await evaluate({ decision: 'needs_review' }, { op: 'neq' })).toMatchObject({
      port: 'true',
    });
    expect(await evaluate({ decision: 'approve_free' }, { op: 'neq' })).toMatchObject({
      port: 'false',
    });
    expect(
      await evaluate(
        { decision: 'approve_with_fee' },
        { op: 'in', value: ['approve_free', 'approve_with_fee'] },
      ),
    ).toMatchObject({ port: 'true' });
    expect(
      await evaluate({ decision: 'needs_review' }, { op: 'in', value: ['approve_free'] }),
    ).toMatchObject({ port: 'false' });
    expect(await evaluate({ score: 3 }, { field: 'score', value: '3' })).toMatchObject({
      port: 'true',
    });
    expect(await evaluate({ ready: true }, { field: 'ready', value: 'true' })).toMatchObject({
      port: 'true',
    });
  });

  it('reads nested fields', async () => {
    const outcome = await evaluate(
      { data: { severity: 'urgent' } },
      { field: 'data.severity', value: 'urgent' },
    );
    expect(outcome).toMatchObject({ port: 'true', output: { value: 'urgent' } });
  });

  it('treats a missing field as null with a warning that names the path, not the data', async () => {
    const outcome = await evaluate({ other: 'x' });
    expect(outcome).toMatchObject({
      port: 'false',
      output: { value: null, result: false },
      logs: [
        {
          level: 'warn',
          msg: 'steps["Apply early check-in policy"].decision was not found; used null instead.',
        },
        { level: 'info', msg: CONDITION_COPY.result(false) },
      ],
    });
    expect(await evaluate({ other: 'x' }, { op: 'neq' })).toMatchObject({ port: 'true' });
  });

  it('treats a step that did not run in this run (another branch) as null', async () => {
    const outcome = await evaluate(undefined);
    expect(outcome).toMatchObject({
      port: 'false',
      output: { value: null },
      logs: [
        { level: 'warn', msg: CONDITION_COPY.notRun('Apply early check-in policy') },
        { level: 'info', msg: CONDITION_COPY.result(false) },
      ],
    });
  });

  it('fails without retry when the step it reads is not in the flow', async () => {
    const node = conditionNode({ stepNodeId: 'n9' });
    const outcome = await conditionHandler.run(
      node,
      runContext({ definition: definitionOf([agentNode, conditionNode()]) }),
      stepDeps(),
    );
    expect(outcome).toEqual({
      kind: 'failed',
      error: CONDITION_COPY.missingStep,
      retryable: false,
    });
    expect(await conditionHandler.run(conditionNode(), runContext(), stepDeps())).toMatchObject({
      kind: 'failed',
      retryable: false,
    });
  });
});
