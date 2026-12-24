import { describe, expect, it } from 'vitest';
import {
  APPROVAL_AT,
  APPROVER,
  AUTO_APPROVE_AFTER,
  type DemoState,
  decide,
  finishedState,
  initialState,
  tick,
  view,
} from './hero-demo-model';

function run(frames: number, from: DemoState = initialState): DemoState {
  let s = from;
  for (let i = 0; i < frames; i++) s = tick(s);
  return s;
}

const states = (s: DemoState) => view(s).steps.map((st) => st.state);

describe('hero demo', () => {
  it('runs the first steps, then waits for approval', () => {
    expect(states(run(5))).toEqual([
      'running',
      'queued',
      'queued',
      'queued',
      'queued',
      'queued',
      'queued',
    ]);
    const waiting = run(APPROVAL_AT + 2);
    expect(view(waiting).waiting).toBe(true);
    expect(states(waiting).slice(0, 4)).toEqual(['done', 'done', 'done', 'waiting']);
    expect(view(waiting).status).toBe('Waiting for approval');
  });

  it('ticks the contract fields in one at a time', () => {
    const fields = [29, 35, 40, 45].map((f) => view(run(f)).steps[2]?.fields.length);
    expect(fields).toEqual([0, 1, 2, 3]);
  });

  it('lets the scripted approver decide when the visitor does not', () => {
    const s = run(APPROVAL_AT + AUTO_APPROVE_AFTER);
    expect(s.decision).toBe('approved');
    expect(view(s).decidedText).toBe(`${APPROVER} approved in 3.4 s. The agent carries on.`);
    expect(view(run(APPROVAL_AT + 20)).cursor).toBe('moved');
  });

  it('takes the visitor’s decision only while the approval waits', () => {
    expect(decide(run(10), 'declined')).toEqual(run(10));
    const declined = decide(run(APPROVAL_AT + 5), 'declined');
    expect(declined.by).toBe('visitor');
    const end = run(40, declined);
    expect(view(end).done).toBe(true);
    expect(view(end).status).toBe('Completed, fee declined');
    expect(view(end).steps[5]?.text).toContain('15:00');
  });

  it('seals every step to the ledger, then starts the next run', () => {
    const done = view(finishedState());
    expect(done.steps.every((st) => st.state === 'done')).toBe(true);
    expect(done.ledger).toHaveLength(7);
    const next = run(200);
    expect(next.run).toBeGreaterThan(0);
    expect(view(next).runId).not.toBe(view(initialState).runId);
  });
});
