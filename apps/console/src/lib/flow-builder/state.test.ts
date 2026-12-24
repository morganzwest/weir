import { blankFlowDraft, type FlowDraft, flowDraftSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { clipOf, clipText, parseClip } from './clipboard';
import {
  type BuilderAction,
  type BuilderState,
  builderReducer,
  canRedo,
  canUndo,
  connectProblem,
  HISTORY_LIMIT,
  initBuilderState,
  isDirty,
  nextNodeId,
  redoLabel,
  undoLabel,
} from './state';

const context = { agents: [{ id: 'ag_01h455vb4pex5vsknk084sn02q', name: 'Front desk' }] };

function start(draft: FlowDraft = blankFlowDraft({ kind: 'event', name: 'guest.message' })) {
  return initBuilderState({ name: 'Early check-in', draft }, 1);
}

const run = (state: BuilderState, ...actions: BuilderAction[]) =>
  actions.reduce(builderReducer, state);

const add = (nodeType: string, position?: { x: number; y: number }): BuilderAction => ({
  type: 'addNode',
  nodeType,
  context,
  ...(position ? { position } : {}),
});

const select = (id: string): BuilderAction => ({ type: 'select', selection: { kind: 'node', id } });

describe('builderReducer: add', () => {
  it('adds after the selected step, connects its first free port and selects the new step', () => {
    const state = run(start(), select('n1'), add('http'));
    const node = state.doc.draft.nodes.find((n) => n.id === 'n2');
    expect(node).toMatchObject({ type: 'http', name: 'HTTP request', x: 400, y: 240 });
    expect(node?.cfg).toMatchObject({ method: 'POST' });
    expect(state.doc.draft.edges).toEqual([{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }]);
    expect(state.selection).toEqual({ kind: 'node', id: 'n2' });
    expect(isDirty(state)).toBe(true);
    // The draft is still a valid FR-65 draft.
    expect(flowDraftSchema.safeParse(state.doc.draft).success).toBe(true);
  });

  it('shifts right while the spot is taken and leaves a used port alone', () => {
    const state = run(start(), select('n1'), add('http'), select('n1'), add('delay'));
    const delay = state.doc.draft.nodes.find((n) => n.id === 'n3');
    expect(delay).toMatchObject({ x: 700, y: 240 });
    // The trigger's only port already leads to n2, so n3 is not connected.
    expect(state.doc.draft.edges.filter((e) => e.to === 'n3')).toEqual([]);
  });

  it('drops at a snapped position without connecting, and uses the lowest free ID', () => {
    const state = run(start(), add('emit', { x: 517, y: 303 }));
    expect(state.doc.draft.nodes.at(-1)).toMatchObject({ id: 'n2', x: 520, y: 300 });
    expect(state.doc.draft.edges).toEqual([]);
    expect(nextNodeId(run(state, { type: 'deleteNode', id: 'n2' }).doc.draft)).toBe('n2');
  });

  it('a new condition reads the most recent agent step', () => {
    const state = run(start(), select('n1'), add('agent'), add('condition'));
    const condition = state.doc.draft.nodes.find((n) => n.type === 'condition');
    expect(condition?.cfg).toMatchObject({ stepNodeId: 'n2', field: 'decision' });
    expect(state.doc.draft.nodes.find((n) => n.type === 'agent')?.cfg.agentId).toBe(
      context.agents[0]?.id,
    );
  });

  it('ignores the trigger and unknown types', () => {
    const state = start();
    expect(run(state, add('trigger'))).toBe(state);
    expect(run(state, add('nope'))).toBe(state);
  });
});

describe('builderReducer: delete', () => {
  it('removes the step and its connections and clears conditions that read it', () => {
    let state = run(start(), select('n1'), add('agent'), add('condition'), add('emit'));
    state = run(state, { type: 'deleteNode', id: 'n2' });
    expect(state.doc.draft.nodes.map((n) => n.id)).toEqual(['n1', 'n3', 'n4']);
    expect(state.doc.draft.edges).toEqual([
      { id: 'n3-n4-true', from: 'n3', to: 'n4', port: 'true' },
    ]);
    expect(state.doc.draft.nodes.find((n) => n.id === 'n3')?.cfg.stepNodeId).toBe('');
  });

  it('never deletes the trigger', () => {
    const state = start();
    expect(run(state, { type: 'deleteNode', id: 'n1' })).toBe(state);
  });

  it('deletes a connection and clears its selection', () => {
    let state = run(start(), select('n1'), add('http'));
    state = run(state, { type: 'select', selection: { kind: 'edge', id: 'n1-n2-out' } });
    state = run(state, { type: 'deleteEdge', id: 'n1-n2-out' });
    expect(state.doc.draft.edges).toEqual([]);
    expect(state.selection).toBeNull();
  });
});

describe('builderReducer: connect', () => {
  it('replaces the edge of the same output port (one edge per port)', () => {
    let state = run(start(), add('http', { x: 400, y: 200 }), add('emit', { x: 400, y: 400 }));
    state = run(state, { type: 'connect', from: 'n1', port: 'out', to: 'n2' });
    state = run(state, { type: 'connect', from: 'n1', port: 'out', to: 'n3' });
    expect(state.doc.draft.edges).toEqual([{ id: 'n1-n3-out', from: 'n1', to: 'n3', port: 'out' }]);
  });

  it('keeps one edge per branch port and allows many inbound', () => {
    let state = run(start(), add('condition', { x: 0, y: 200 }), add('emit', { x: 0, y: 400 }));
    state = run(
      state,
      { type: 'connect', from: 'n1', port: 'out', to: 'n2' },
      { type: 'connect', from: 'n2', port: 'true', to: 'n3' },
      { type: 'connect', from: 'n2', port: 'false', to: 'n3' },
    );
    expect(state.doc.draft.edges.map((e) => e.id)).toEqual([
      'n1-n2-out',
      'n2-n3-true',
      'n2-n3-false',
    ]);
  });

  it('refuses self connections, the trigger as a target and unknown ports', () => {
    const state = run(start(), add('http', { x: 0, y: 200 }));
    const { draft } = state.doc;
    expect(connectProblem(draft, 'n2', 'out', 'n2')).toBe('Cannot connect a step to itself');
    expect(connectProblem(draft, 'n2', 'out', 'n1')).toBe('The trigger has no input');
    expect(connectProblem(draft, 'n1', 'true', 'n2')).not.toBeNull();
    expect(run(state, { type: 'connect', from: 'n2', port: 'out', to: 'n1' })).toBe(state);
  });
});

describe('builderReducer: move', () => {
  it('snaps to the grid, keeps coordinates at or above zero and is a no-op when unchanged', () => {
    let state = run(start(), { type: 'moveNode', id: 'n1', x: 133, y: -50, at: 0 });
    expect(state.doc.draft.nodes[0]).toMatchObject({ x: 140, y: 0 });
    const same = run(state, { type: 'moveNode', id: 'n1', x: 141, y: 0, at: 1 });
    expect(same).toBe(state);
    state = run(state, { type: 'moveNode', id: 'n1', x: 200, y: 0, at: 5000 });
    expect(state.past).toHaveLength(2);
  });

  it('a burst of moves of one step is one undo entry', () => {
    const state = run(
      start(),
      { type: 'moveNode', id: 'n1', x: 420, y: 40, at: 0 },
      { type: 'moveNode', id: 'n1', x: 440, y: 40, at: 300 },
      { type: 'moveNode', id: 'n1', x: 460, y: 40, at: 600 },
    );
    expect(state.past).toHaveLength(1);
    expect(run(state, { type: 'undo' }).doc.draft.nodes[0]).toMatchObject({ x: 400 });
  });
});

describe('builderReducer: undo and redo', () => {
  it('undoes and redoes edits, and a new edit clears redo', () => {
    const base = start();
    let state = run(base, select('n1'), add('http'));
    expect(canUndo(state)).toBe(true);
    state = run(state, { type: 'undo' });
    expect(state.doc).toBe(base.doc);
    expect(state.selection).toBeNull();
    expect(isDirty(state)).toBe(false);
    expect(canRedo(state)).toBe(true);
    state = run(state, { type: 'redo' });
    expect(state.doc.draft.nodes).toHaveLength(2);
    state = run(state, { type: 'undo' }, add('emit'));
    expect(canRedo(state)).toBe(false);
  });

  it('keeps at most 60 levels', () => {
    let state = start();
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) {
      state = run(state, {
        type: 'moveNode',
        id: 'n1',
        x: 400 + (i + 1) * 20,
        y: 40,
        at: i * 10_000,
      });
    }
    expect(state.past).toHaveLength(HISTORY_LIMIT);
    for (let i = 0; i < HISTORY_LIMIT; i += 1) state = run(state, { type: 'undo' });
    expect(canUndo(state)).toBe(false);
    expect(state.doc.draft.nodes[0]?.x).toBe(400 + 5 * 20);
  });

  it('nothing to undo or redo leaves the state alone', () => {
    const state = start();
    expect(run(state, { type: 'undo' })).toBe(state);
    expect(run(state, { type: 'redo' })).toBe(state);
  });
});

describe('builderReducer: duplicate, arrange, rename, save', () => {
  it('duplicates a step at +40,+40 as "{name} (copy)" and selects it; never the trigger', () => {
    const state = run(start(), select('n1'), add('http'), { type: 'duplicateNode', id: 'n2' });
    expect(state.doc.draft.nodes.at(-1)).toMatchObject({
      id: 'n3',
      name: 'HTTP request (copy)',
      x: 440,
      y: 280,
    });
    expect(state.selection).toEqual({ kind: 'node', id: 'n3' });
    expect(run(state, { type: 'duplicateNode', id: 'n1' })).toBe(state);
  });

  it('arranges in rows by depth, siblings centred on x 400, unreachable steps last', () => {
    let state = run(
      start(),
      add('condition', { x: 900, y: 900 }),
      add('emit', { x: 0, y: 0 }),
      add('delay', { x: 0, y: 0 }),
      add('http', { x: 0, y: 0 }),
    );
    state = run(
      state,
      { type: 'connect', from: 'n1', port: 'out', to: 'n2' },
      { type: 'connect', from: 'n2', port: 'true', to: 'n3' },
      { type: 'connect', from: 'n2', port: 'false', to: 'n4' },
      { type: 'arrange' },
    );
    const at = (id: string) => state.doc.draft.nodes.find((n) => n.id === id);
    expect(at('n1')).toMatchObject({ x: 400, y: 40 });
    expect(at('n2')).toMatchObject({ x: 400, y: 240 });
    expect(at('n3')).toMatchObject({ x: 240, y: 440 });
    expect(at('n4')).toMatchObject({ x: 560, y: 440 });
    expect(at('n5')).toMatchObject({ x: 400, y: 640 });
    expect(run(state, { type: 'undo' }).doc.draft.nodes[1]).toMatchObject({ x: 900, y: 900 });
  });

  it('typing a name is one undo entry per burst', () => {
    const state = run(
      start(),
      { type: 'rename', name: 'Early check-in v', at: 0 },
      { type: 'rename', name: 'Early check-in v2', at: 400 },
      { type: 'rename', name: 'Late check-out', at: 3000 },
    );
    expect(state.past.map((d) => d.name)).toEqual(['Early check-in', 'Early check-in v2']);
  });

  it('edits the description as one undo entry per burst and marks the draft dirty', () => {
    const state = run(
      start(),
      { type: 'describe', description: 'Guests ask', at: 0 },
      { type: 'describe', description: 'Guests ask to arrive early', at: 500 },
    );
    expect(state.doc.description).toBe('Guests ask to arrive early');
    expect(state.past).toHaveLength(1);
    expect(isDirty(state)).toBe(true);
    expect(run(state, { type: 'undo' }).doc.description).toBeUndefined();
  });

  it('tracks the saved document and revision; reset clears history', () => {
    let state = run(start(), select('n1'), add('http'));
    state = run(state, { type: 'saved', doc: state.doc, revision: 2 });
    expect(isDirty(state)).toBe(false);
    expect(state.saved.revision).toBe(2);
    expect(canUndo(state)).toBe(true);
    state = run(state, { type: 'undo' });
    expect(isDirty(state)).toBe(true);
    state = run(state, {
      type: 'reset',
      doc: { name: 'Other', draft: start().doc.draft },
      revision: 5,
    });
    expect(canUndo(state)).toBe(false);
    expect(state.saved.revision).toBe(5);
    expect(isDirty(state)).toBe(false);
  });

  it('updateNode changes name and cfg, coalescing a burst', () => {
    let state = run(start(), add('emit', { x: 0, y: 200 }));
    state = run(
      state,
      { type: 'updateNode', id: 'n2', patch: { cfg: { event: 'a' } }, at: 0, coalesceKey: 'event' },
      {
        type: 'updateNode',
        id: 'n2',
        patch: { cfg: { event: 'ab' } },
        at: 200,
        coalesceKey: 'event',
      },
    );
    expect(state.past).toHaveLength(2);
    expect(state.doc.draft.nodes[1]?.cfg).toEqual({ event: 'ab' });
  });

  it('updateNode on the trigger step keeps the flow trigger equal to its cfg (T5.3)', () => {
    const triggerId = start().doc.draft.nodes[0]?.id as string;
    const cfg = { kind: 'schedule', name: 'schedule.daily', cron: '0 7 * * *' };
    const state = run(start(), { type: 'updateNode', id: triggerId, patch: { cfg }, at: 0 });
    expect(state.doc.draft.trigger).toEqual(cfg);
    expect(flowDraftSchema.safeParse(state.doc.draft).success).toBe(true);
  });
});

describe('builderReducer: replaceDraft (T5.5)', () => {
  it('replaces the draft as one undo entry and drops a selection that no longer exists', () => {
    const before = run(start(), select('n1'), add('http'));
    const restored = blankFlowDraft({ kind: 'event', name: 'guest.other' });
    const state = run(before, { type: 'replaceDraft', draft: restored });
    expect(state.doc.draft).toBe(restored);
    expect(state.selection).toBeNull();
    expect(run(state, { type: 'undo' }).doc).toBe(before.doc);
  });
});

// D-157: context menu actions.
describe('builderReducer: context menu actions (D-157)', () => {
  /** Trigger n1 -> condition n2 -(true)-> http n3; n2 -(false)-> emit n4. */
  function branched() {
    let state = run(start(), select('n1'), add('condition'));
    state = run(state, add('http', { x: 300, y: 320 }), add('emit', { x: 560, y: 320 }));
    return run(
      state,
      { type: 'connect', from: 'n2', port: 'true', to: 'n3' },
      { type: 'connect', from: 'n2', port: 'false', to: 'n4' },
    );
  }

  it('pastes copied steps with new IDs, keeps their connections and points conditions at the copies', () => {
    let state = branched();
    state = run(state, {
      type: 'updateNode',
      id: 'n2',
      patch: { cfg: { ...state.doc.draft.nodes[1]?.cfg, stepNodeId: 'n2' } },
      at: 0,
    });
    const clip = parseClip(clipText(clipOf(state.doc.draft, ['n1', 'n2', 'n3']) ?? fail()));
    expect(clip?.nodes.map((n) => n.id)).toEqual(['n2', 'n3']); // never the trigger
    const pasted = run(state, { type: 'paste', clip: clip ?? fail(), at: { x: 1000, y: 600 } });
    const { nodes, edges } = pasted.doc.draft;
    expect(nodes.slice(-2).map((n) => [n.id, n.name, n.x, n.y])).toEqual([
      ['n5', 'Condition (copy)', 1100, 600],
      ['n6', 'HTTP request (copy)', 1000, 680],
    ]);
    expect(nodes.at(-2)?.cfg.stepNodeId).toBe('n5');
    expect(edges.filter((e) => e.from === 'n5')).toEqual([
      { id: 'n5-n6-true', from: 'n5', to: 'n6', port: 'true' },
    ]);
    expect(pasted.selection).toEqual({ kind: 'nodes', ids: ['n5', 'n6'] });
    expect(undoLabel(pasted)).toBe('paste');
    expect(run(pasted, { type: 'undo' }).doc).toBe(state.doc);
    expect(flowDraftSchema.safeParse(pasted.doc.draft).success).toBe(true);
  });

  it('pastes at an offset without a point and refuses text that is not copied steps', () => {
    const state = branched();
    const clip = clipOf(state.doc.draft, ['n3']) ?? fail();
    const pasted = run(state, { type: 'paste', clip });
    expect(pasted.doc.draft.nodes.at(-1)).toMatchObject({ id: 'n5', x: 340, y: 360 });
    expect(parseClip('{"hello":1}')).toBeNull();
    expect(parseClip('weir.flow-steps but not JSON')).toBeNull();
  });

  it('inserts a step into a connection, keeping its port and moving what follows down', () => {
    const state = branched();
    const next = run(state, {
      type: 'insertNode',
      nodeType: 'delay',
      context,
      where: { kind: 'edge', id: 'n2-n3-true' },
    });
    const { nodes, edges } = next.doc.draft;
    expect(edges).toContainEqual({ id: 'n2-n5-true', from: 'n2', to: 'n5', port: 'true' });
    expect(edges).toContainEqual({ id: 'n5-n3-out', from: 'n5', to: 'n3', port: 'out' });
    expect(edges.some((e) => e.id === 'n2-n3-true')).toBe(false);
    expect(nodes.find((n) => n.id === 'n5')).toMatchObject({ x: 300, y: 320 });
    expect(nodes.find((n) => n.id === 'n3')).toMatchObject({ x: 300, y: 520 });
    // The other branch stays where it was.
    expect(nodes.find((n) => n.id === 'n4')).toMatchObject({ x: 560, y: 320 });
    expect(next.selection).toEqual({ kind: 'node', id: 'n5' });
    expect(undoLabel(next)).toBe('insert step');
  });

  it('inserts after a port and before a step', () => {
    const state = branched();
    const after = run(state, {
      type: 'insertNode',
      nodeType: 'emit',
      context,
      where: { kind: 'after', id: 'n3' },
    });
    expect(after.doc.draft.edges).toContainEqual({
      id: 'n3-n5-out',
      from: 'n3',
      to: 'n5',
      port: 'out',
    });
    const before = run(state, {
      type: 'insertNode',
      nodeType: 'delay',
      context,
      where: { kind: 'before', id: 'n2' },
    });
    expect(before.doc.draft.edges).toContainEqual({
      id: 'n1-n5-out',
      from: 'n1',
      to: 'n5',
      port: 'out',
    });
    expect(before.doc.draft.edges).toContainEqual({
      id: 'n5-n2-out',
      from: 'n5',
      to: 'n2',
      port: 'out',
    });
    expect(before.doc.draft.edges.some((e) => e.from === 'n1' && e.to === 'n2')).toBe(false);
    // Never before the trigger.
    const trigger = run(state, {
      type: 'insertNode',
      nodeType: 'delay',
      context,
      where: { kind: 'before', id: 'n1' },
    });
    expect(trigger).toBe(state);
  });

  it('aligns steps and arranges only the selection', () => {
    const state = branched();
    const left = run(state, { type: 'align', ids: ['n3', 'n4'], to: 'left' });
    expect(left.doc.draft.nodes.filter((n) => n.x === 300).map((n) => n.id)).toEqual(['n3', 'n4']);
    const top = run(state, { type: 'align', ids: ['n2', 'n3'], to: 'top' });
    expect(top.doc.draft.nodes.find((n) => n.id === 'n3')?.y).toBe(240);
    const centre = run(state, { type: 'align', ids: ['n3', 'n4'], to: 'centre' });
    expect(centre.doc.draft.nodes.find((n) => n.id === 'n4')?.x).toBe(440);
    expect(undoLabel(centre)).toBe('align steps');
    const arranged = run(state, { type: 'arrangeSelection', ids: ['n2', 'n3', 'n4'] });
    const at = (id: string) => arranged.doc.draft.nodes.find((n) => n.id === id);
    expect(at('n3')?.y).toBe(at('n4')?.y);
    expect((at('n3')?.y ?? 0) - (at('n2')?.y ?? 0)).toBe(200);
    expect(at('n1')).toEqual(state.doc.draft.nodes[0]);
  });

  it('selects all, deletes several steps as one entry and changes a branch', () => {
    const state = branched();
    const all = run(state, { type: 'selectAll' });
    expect(all.selection).toEqual({ kind: 'nodes', ids: ['n1', 'n2', 'n3', 'n4'] });
    const deleted = run(all, { type: 'deleteNodes', ids: ['n1', 'n3', 'n4'] });
    expect(deleted.doc.draft.nodes.map((n) => n.id)).toEqual(['n1', 'n2']);
    expect(deleted.selection).toEqual({ kind: 'nodes', ids: ['n1', 'n2'] });
    expect(undoLabel(deleted)).toBe('delete 2 steps');
    expect(redoLabel(run(deleted, { type: 'undo' }))).toBe('delete 2 steps');
    const swapped = run(state, { type: 'changeBranch', id: 'n2-n3-true', port: 'false' });
    // The false port had n4: a port has one connection, so it now leads to n3 only.
    expect(swapped.doc.draft.edges.filter((e) => e.from === 'n2')).toEqual([
      { id: 'n2-n3-false', from: 'n2', to: 'n3', port: 'false' },
    ]);
    expect(run(state, { type: 'changeBranch', id: 'n1-n2-out', port: 'true' })).toBe(state);
  });
});

function fail(): never {
  throw new Error('expected a value');
}
