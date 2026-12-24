import { blankFlowDraft, type FlowDraft } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { MENU_COPY, type MenuContext, type MenuEntry, menuFor } from './context-menu';
import { builderReducer, initBuilderState } from './state';

const context = { agents: [] };

function draft(): FlowDraft {
  let state = initBuilderState(
    { name: 'Menus', draft: blankFlowDraft({ kind: 'event', name: 'guest.message' }) },
    1,
  );
  state = builderReducer(state, { type: 'select', selection: { kind: 'node', id: 'n1' } });
  state = builderReducer(state, { type: 'addNode', nodeType: 'condition', context });
  state = builderReducer(state, {
    type: 'addNode',
    nodeType: 'http',
    context,
    position: { x: 300, y: 320 },
  });
  state = builderReducer(state, { type: 'connect', from: 'n2', port: 'true', to: 'n3' });
  return state.doc.draft;
}

const ctx = (over: Partial<MenuContext> = {}): MenuContext => ({
  draft: draft(),
  readOnly: false,
  modKey: 'Ctrl+',
  canPaste: false,
  undo: 'add step',
  redo: null,
  usedBy: () => 0,
  ...over,
});

const labels = (entries: readonly MenuEntry[] | undefined) =>
  (entries ?? []).map((e) => (e.kind === 'separator' ? '—' : e.label));
const find = (entries: readonly MenuEntry[] | undefined, label: string) =>
  entries?.find((e) => e.kind !== 'separator' && e.label === label);

describe('menuFor (D-157)', () => {
  it('builds the canvas menu with shortcuts and the reasons items are disabled', () => {
    const menu = menuFor({ kind: 'pane', point: { x: 0, y: 0 } }, ctx());
    expect(menu?.title).toBe('Canvas');
    expect(labels(menu?.entries)).toEqual([
      'Add step here',
      'Paste',
      'Select all',
      '—',
      'Auto-arrange steps',
      'Fit to screen',
      'Zoom to 100%',
      '—',
      'Validate flow',
      'Test run…',
      '—',
      'Undo add step',
      'Redo',
    ]);
    expect(find(menu?.entries, 'Paste')).toMatchObject({
      shortcut: 'Ctrl+V',
      disabled: MENU_COPY.nothingCopied,
    });
    expect(find(menu?.entries, 'Redo')).toMatchObject({ disabled: MENU_COPY.nothingToRedo });
    expect(find(menu?.entries, 'Fit to screen')).toMatchObject({ shortcut: 'Shift+1' });
  });

  it('keeps only items that change nothing for read-only members', () => {
    const menu = menuFor({ kind: 'pane', point: { x: 0, y: 0 } }, ctx({ readOnly: true }));
    expect(labels(menu?.entries)).toEqual(['Select all', '—', 'Fit to screen', 'Zoom to 100%']);
    const step = menuFor({ kind: 'node', id: 'n3' }, ctx({ readOnly: true }));
    expect(labels(step?.entries)).toEqual([
      'Open settings',
      'Copy',
      '—',
      'Values this step provides',
      'Used by 0 later steps',
      'Recent runs of this flow',
    ]);
  });

  it('never lets the trigger be deleted and offers its schema only for contracts', () => {
    const menu = menuFor({ kind: 'node', id: 'n1' }, ctx());
    expect(menu?.subtitle).toBe('Trigger · n1');
    expect(find(menu?.entries, 'Delete step')).toMatchObject({
      destructive: true,
      disabled: MENU_COPY.triggerDelete,
    });
    expect(find(menu?.entries, 'View contract schema')).toBeUndefined();
    expect(menu?.entries.at(-1)).toMatchObject({ label: 'Delete step' });
  });

  it('counts the steps that use a step and lists where it can connect', () => {
    const menu = menuFor({ kind: 'node', id: 'n2' }, ctx({ usedBy: () => 2 }));
    expect(find(menu?.entries, 'Used by 2 later steps')).not.toHaveProperty('disabled');
    const connect = find(menu?.entries, 'Connect to');
    expect(connect?.kind === 'sub' ? connect.items.map((i) => i.value) : []).toEqual(['true:n3']);
  });

  it('changes branches only on conditions and approvals, and disconnects only a used port', () => {
    const condition = menuFor({ kind: 'edge', id: 'n2-n3-true' }, ctx());
    const branch = find(condition?.entries, 'Change branch');
    expect(branch?.kind === 'sub' ? branch.items.map((i) => i.value) : []).toEqual(['false']);
    const plain = menuFor({ kind: 'edge', id: 'n1-n2-out' }, ctx());
    expect(find(plain?.entries, 'Change branch')).toMatchObject({
      disabled: MENU_COPY.branchOnly,
    });
    const free = menuFor({ kind: 'port', id: 'n2', port: 'false' }, ctx());
    expect(free?.title).toBe('false branch');
    expect(find(free?.entries, 'Disconnect')).toMatchObject({
      disabled: MENU_COPY.nothingConnected,
    });
  });

  it('names the selection and leaves the trigger out of the delete count', () => {
    const menu = menuFor({ kind: 'nodes', ids: ['n1', 'n2', 'n3'] }, ctx());
    expect(menu?.title).toBe('3 steps selected');
    expect(menu?.entries.at(-1)).toMatchObject({ label: 'Delete 2 steps', destructive: true });
  });
});
