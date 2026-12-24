// Hand off step handler (D-278): renders, never writes; the advancer raises the hand-off.

import type { FlowNodeOf } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { handoffStepRequestOf, turnFailureOf } from '../handoff';
import { runContext, stepDeps } from '../test/handler-context';
import { HANDOFF_STEP_COPY, handoffHandler } from './handoff';

function handoffNode(cfg: Partial<FlowNodeOf<'handoff'>['cfg']> = {}): FlowNodeOf<'handoff'> {
  return {
    id: 'n4',
    type: 'handoff',
    name: 'Hand off',
    x: 0,
    y: 0,
    cfg: { reason: 'Unit {{ event.data.unit }} needs a person', ...cfg },
  };
}

describe('handoffHandler', () => {
  it('renders the reason and summary and returns the request with the conversation', async () => {
    const context = runContext({ data: { unit: '4B', conversationId: 'conv-1' } });
    const outcome = await handoffHandler.run(
      handoffNode({ summary: 'Guest in {{ event.data.unit }}', points: ['teams'] }),
      context,
      stepDeps(),
    );
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: {
        reason: 'Unit 4B needs a person',
        summary: 'Guest in 4B',
        conversationId: 'conv-1',
        points: ['teams'],
      },
    });
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect(outcome.logs?.map((l) => l.msg)).toContain(HANDOFF_STEP_COPY.requested(true));
    expect(handoffStepRequestOf(outcome.output)).toEqual({
      reason: 'Unit 4B needs a person',
      summary: 'Guest in 4B',
      conversationId: 'conv-1',
      points: ['teams'],
    });
  });

  it('hands off the run when the event has no conversation', async () => {
    const outcome = await handoffHandler.run(handoffNode(), runContext({ data: {} }), stepDeps());
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { conversationId: null, points: null, summary: '' },
    });
  });

  it('is a dry run in a test run, so nothing is raised', async () => {
    const outcome = await handoffHandler.run(
      handoffNode(),
      runContext({ data: { unit: '4B' }, test: true }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'completed', output: { dryRun: true } });
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect(handoffStepRequestOf(outcome.output)).toBeNull();
  });

  it('fails without retrying when the reason renders empty', async () => {
    const outcome = await handoffHandler.run(
      handoffNode({ reason: '{{ event.data.missing }}' }),
      runContext({ data: {} }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: HANDOFF_STEP_COPY.emptyReason,
    });
  });

  it('clips a long reason to 500 characters', async () => {
    const outcome = await handoffHandler.run(
      handoffNode({ reason: '{{ event.data.long }}' }),
      runContext({ data: { long: 'x'.repeat(900) } }),
      stepDeps(),
    );
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect((outcome.output as { reason: string }).reason).toHaveLength(500);
  });
});

describe('turnFailureOf (D-277)', () => {
  const turn = (action: string, reason: string | null = null) => ({
    action: action as never,
    reason,
    contractName: null,
  });

  it('names the failures that hand off', () => {
    expect(turnFailureOf(turn('failed', 'x'))).toBe('failed');
    expect(turnFailureOf(turn('blocked', 'x'))).toBe('blocked');
    expect(turnFailureOf(turn('over_budget', 'x'))).toBe('overBudget');
    expect(turnFailureOf(turn('called_contract', 'The tool failed.'))).toBe('toolFailed');
  });

  it('does not hand off answered, skipped or successful contract turns', () => {
    expect(turnFailureOf(turn('answered'))).toBeNull();
    expect(turnFailureOf(turn('skipped', 'paused'))).toBeNull();
    expect(turnFailureOf(turn('called_contract'))).toBeNull();
  });
});

describe('handoffStepRequestOf', () => {
  it('reads only the points it knows and ignores outputs that are not requests', () => {
    expect(
      handoffStepRequestOf({ reason: 'r', points: ['teams', 'slack'], conversationId: 7 }),
    ).toEqual({ reason: 'r', summary: '', conversationId: null, points: ['teams'] });
    expect(handoffStepRequestOf(null)).toBeNull();
    expect(handoffStepRequestOf({ summary: 's' })).toBeNull();
  });
});
