import { describe, expect, it } from 'vitest';
import {
  buildCausationTrace,
  type TraceEventInput,
  type TraceNode,
  type TraceRunInput,
  type TraceTurnInput,
} from './build';

// Fixtures follow the prototype's causation model (sim-engine.md §7): an emit publishes with the
// run's trigger as causation and `meta.fromRun`; an agent's contract call with the triggering
// event as causation and `meta.viaTurn`.

const at = (s: number) => `2026-12-05T10:00:${String(s).padStart(2, '0')}.000Z`;

function evt(id: string, s: number, extra: Partial<TraceEventInput> = {}): TraceEventInput {
  return {
    id,
    ts: at(s),
    name: `name.${id}`,
    status: 'accepted',
    source: { kind: 'human', label: 'Sam Tester' },
    causationId: null,
    test: false,
    meta: {},
    ...extra,
  };
}

function run(id: string, eventId: string, s: number, extra: Partial<TraceRunInput> = {}) {
  return {
    id,
    eventId,
    flowId: `flw_${id}`,
    flowName: `Flow ${id}`,
    flowVersion: 1,
    draftRevision: null,
    status: 'completed',
    test: false,
    createdAt: at(s),
    ...extra,
  } satisfies TraceRunInput;
}

function turn(id: string, eventId: string, s: number, extra: Partial<TraceTurnInput> = {}) {
  return {
    id,
    eventId,
    agentId: `agt_${id}`,
    agentName: `Agent ${id}`,
    outcome: 'called',
    ts: at(s),
    ...extra,
  } satisfies TraceTurnInput;
}

/** `kind:id` lines indented two spaces per depth: easy to read in a failing test. */
function outline(nodes: TraceNode[], depth = 0): string[] {
  return nodes.flatMap((node) => [
    `${'  '.repeat(depth)}${node.kind}:${node.id}`,
    ...outline(node.children, depth + 1),
  ]);
}

describe('buildCausationTrace', () => {
  it('is empty for no events', () => {
    expect(buildCausationTrace({ events: [] })).toEqual([]);
  });

  it('nests a two-flow emit chain under runs', () => {
    const tree = buildCausationTrace({
      events: [
        evt('e1', 0),
        evt('e2', 2, {
          causationId: 'e1',
          source: { kind: 'flow', label: 'Flow r1' },
          meta: { fromRun: 'r1' },
        }),
        evt('e3', 4, {
          causationId: 'e2',
          source: { kind: 'flow', label: 'Flow r2' },
          meta: { fromRun: 'r2' },
        }),
      ],
      runs: [run('r1', 'e1', 1), run('r2', 'e2', 3)],
    });
    expect(outline(tree)).toEqual([
      'event:e1',
      '  run:r1',
      '    event:e2',
      '      run:r2',
      '        event:e3',
    ]);
    const root = tree[0];
    expect(root).toMatchObject({
      kind: 'event',
      name: 'name.e1',
      status: 'accepted',
      source: { kind: 'human', label: 'Sam Tester' },
      replayOf: null,
    });
    expect(root?.children[0]).toMatchObject({
      kind: 'run',
      flowName: 'Flow r1',
      flowVersion: 1,
      status: 'completed',
    });
  });

  it('puts turns before runs, and contract calls under their turn', () => {
    const tree = buildCausationTrace({
      events: [
        evt('e1', 0, { source: { kind: 'channel', label: 'Web chat' } }),
        evt('e2', 3, {
          causationId: 'e1',
          source: { kind: 'agent', label: 'Agent t1' },
          meta: { viaTurn: 't1' },
        }),
        evt('e3', 5, { causationId: 'e2', meta: { fromRun: 'r2' } }),
      ],
      runs: [run('r1', 'e1', 1), run('r2', 'e2', 4)],
      turns: [turn('t1', 'e1', 2), turn('t0', 'e1', 1, { outcome: 'answered' })],
    });
    expect(outline(tree)).toEqual([
      'event:e1',
      '  turn:t0',
      '  turn:t1',
      '    event:e2',
      '      run:r2',
      '        event:e3',
      '  run:r1',
    ]);
    expect(tree[0]?.children[0]).toMatchObject({
      kind: 'turn',
      agentId: 'agt_t0',
      agentName: 'Agent t0',
      outcome: 'answered',
    });
  });

  it('nests events caused directly (API causation, replays) after turns and runs', () => {
    const tree = buildCausationTrace({
      events: [
        evt('e1', 0),
        evt('e2', 2, { causationId: 'e1', meta: { fromRun: 'r1' } }),
        evt('e3', 3, { causationId: 'e1', source: { kind: 'api', label: 'Key' } }),
        // A replay of e2 keeps e2's causation but not its other meta (D-08, D-93).
        evt('e4', 5, { causationId: 'e1', meta: { replayOf: 'e2' } }),
      ],
      runs: [run('r1', 'e1', 1)],
    });
    expect(outline(tree)).toEqual([
      'event:e1',
      '  run:r1',
      '    event:e2',
      '  event:e3',
      '  event:e4',
    ]);
    expect(tree[0]?.children[2]).toMatchObject({ kind: 'event', replayOf: 'e2' });
  });

  it('shows blocked events where they were caused, with no children', () => {
    const tree = buildCausationTrace({
      events: [
        evt('e1', 0),
        evt('e2', 2, { causationId: 'e1', status: 'blocked', meta: { fromRun: 'r1' } }),
      ],
      runs: [run('r1', 'e1', 1, { status: 'failed' })],
    });
    expect(outline(tree)).toEqual(['event:e1', '  run:r1', '    event:e2']);
    expect(tree[0]?.children[0]?.children[0]).toMatchObject({ status: 'blocked', children: [] });
  });

  it('makes roots of origins and of events whose cause is not in the set, in time order', () => {
    const tree = buildCausationTrace({
      events: [
        evt('e3', 3),
        evt('e2', 2, { causationId: 'evt_aged_out' }),
        evt('e1', 1),
        evt('e1b', 1),
      ],
    });
    expect(outline(tree)).toEqual(['event:e1', 'event:e1b', 'event:e2', 'event:e3']);
  });

  it('falls back to the causing event when the named run or turn is missing', () => {
    const tree = buildCausationTrace({
      events: [
        evt('e1', 0),
        evt('e2', 1, { causationId: 'e1', meta: { fromRun: 'run_gone' } }),
        evt('e3', 2, { causationId: 'e1', meta: { viaTurn: 'turn_gone' } }),
      ],
    });
    expect(outline(tree)).toEqual(['event:e1', '  event:e2', '  event:e3']);
  });

  it('keeps every row once, even with damaged data', () => {
    const tree = buildCausationTrace({
      events: [
        // A cause cycle cannot be stored through the gateway, but must not hang the page.
        evt('a', 0, { causationId: 'b' }),
        evt('b', 1, { causationId: 'a' }),
        evt('c', 2, { meta: { fromRun: 'r9' }, causationId: 'evt_missing' }),
      ],
      // A run whose trigger event is not in the set still shows, with what it emitted.
      runs: [run('r9', 'evt_missing', 1)],
      turns: [turn('t9', 'evt_missing', 1)],
    });
    const lines = outline(tree);
    expect(lines).toEqual(['turn:t9', 'run:r9', '  event:c', 'event:a', '  event:b']);
    expect(new Set(lines.map((l) => l.trim())).size).toBe(lines.length);
  });

  it('lists several runs of one event in start order (replays of a run included)', () => {
    const tree = buildCausationTrace({
      events: [evt('e1', 0)],
      runs: [
        run('r2', 'e1', 5, { flowName: 'Flow B' }),
        run('r1', 'e1', 1),
        run('r3', 'e1', 5, { flowName: 'Flow B', test: true }),
      ],
    });
    expect(outline(tree)).toEqual(['event:e1', '  run:r1', '  run:r2', '  run:r3']);
    expect(tree[0]?.children[2]).toMatchObject({ test: true });
  });

  it('copies only display fields, never the payload', () => {
    const input = { ...evt('e1', 0), data: { guest: 'Ada' } } as TraceEventInput;
    const [node] = buildCausationTrace({ events: [input] });
    expect(JSON.stringify(node)).not.toContain('Ada');
  });

  it('handles a long chain without recursion trouble', () => {
    const events: TraceEventInput[] = [evt('x0', 0)];
    for (let i = 1; i < 400; i += 1) {
      events.push({
        ...evt(`x${i}`, 0, { causationId: `x${i - 1}` }),
        ts: at(0).replace('.000', `.${String(i).padStart(3, '0')}`),
      });
    }
    const tree = buildCausationTrace({ events });
    let depth = 0;
    let node: TraceNode | undefined = tree[0];
    while (node) {
      depth += 1;
      node = node.children[0];
    }
    expect(depth).toBe(400);
  });
});
