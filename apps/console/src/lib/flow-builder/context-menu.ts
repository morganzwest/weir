// Canvas context menus (T5.2, FR-62, D-157): what each right-click menu offers, as a pure model
// the canvas renders. One menu per target: the empty canvas, a step, the trigger, a connection, a
// multi-step selection and an output port. Every menu has a header naming what was clicked,
// shortcut hints, disabled items with the reason, and destructive items last after a separator.
// Read-only members get only the items that change nothing.

import type { FlowDraft } from '@weir/schemas';
import { type NodeTypeRegistry, nodeTypes } from './registry';
import { connectProblem, nodeOf } from './state';

export type MenuTarget =
  | { kind: 'pane'; point: { x: number; y: number } }
  | { kind: 'node'; id: string }
  | { kind: 'edge'; id: string }
  | { kind: 'nodes'; ids: string[] }
  | { kind: 'port'; id: string; port: string };

export type MenuAction =
  // Canvas
  | 'addHere'
  | 'paste'
  | 'selectAll'
  | 'arrange'
  | 'fit'
  | 'zoomReset'
  | 'validate'
  | 'testRun'
  | 'undo'
  | 'redo'
  // Step
  | 'openSettings'
  | 'rename'
  | 'duplicate'
  | 'copy'
  | 'cut'
  | 'insertAfter'
  | 'insertBefore'
  | 'connectTo'
  | 'values'
  | 'usedBy'
  | 'recentRuns'
  | 'delete'
  // Trigger
  | 'changeTriggerKind'
  | 'viewSchema'
  | 'copySample'
  // Connection
  | 'insertOnEdge'
  | 'changeBranch'
  | 'selectEnds'
  | 'deleteEdge'
  // Selection
  | 'align'
  | 'arrangeSelection'
  // Port
  | 'addOnPort'
  | 'disconnect';

export interface MenuItem {
  kind: 'item';
  action: MenuAction;
  label: string;
  /** Passed back with the action (a port, an alignment, a step ID). */
  value?: string;
  shortcut?: string;
  /** Why it can't be used now; shown as the item's tooltip. */
  disabled?: string;
  destructive?: boolean;
  /** Changes the flow: hidden from read-only members. */
  mutates: boolean;
}

/** A submenu listing the step palette (searchable); the picked entry's key is the value. */
interface MenuSteps {
  kind: 'steps';
  action: MenuAction;
  label: string;
  mutates: true;
}

interface MenuSub {
  kind: 'sub';
  label: string;
  items: MenuItem[];
  disabled?: string;
  mutates: boolean;
}

export type MenuEntry = MenuItem | MenuSteps | MenuSub | { kind: 'separator' };

export interface MenuModel {
  title: string;
  subtitle: string;
  entries: MenuEntry[];
}

export interface MenuContext {
  draft: FlowDraft;
  readOnly: boolean;
  /** `Ctrl+` or `⌘`. */
  modKey: string;
  /** Something was copied in this tab. */
  canPaste: boolean;
  /** What Undo and Redo would do, or null. */
  undo: string | null;
  redo: string | null;
  /** Later steps whose values read this step's output. */
  usedBy: (nodeId: string) => number;
  registry?: NodeTypeRegistry;
}

export const MENU_COPY = {
  nothingCopied: 'Nothing copied yet',
  nothingToUndo: 'Nothing to undo',
  nothingToRedo: 'Nothing to redo',
  notUsed: 'No later step uses its values',
  triggerDelete: 'Every flow needs a trigger. Change its type instead.',
  branchOnly: 'Only condition and approval branches can change',
  nothingConnected: 'Nothing connected yet',
  noTargets: 'No other step can be connected',
  noSchema: 'Only contract triggers have a schema',
} as const;

const TRIGGER_KINDS = [
  { value: 'contract', label: 'A contract is called' },
  { value: 'event', label: 'An event is published' },
  { value: 'webhook', label: 'A webhook is received' },
  { value: 'schedule', label: 'A schedule fires' },
] as const;

const ALIGN = [
  { value: 'left', label: 'Left' },
  { value: 'centre', label: 'Centre' },
  { value: 'right', label: 'Right' },
  { value: 'top', label: 'Top' },
  { value: 'middle', label: 'Middle' },
  { value: 'bottom', label: 'Bottom' },
] as const;

const SEP = { kind: 'separator' } as const;

const item = (
  action: MenuAction,
  label: string,
  mutates: boolean,
  extra: Partial<Omit<MenuItem, 'kind' | 'action' | 'label' | 'mutates'>> = {},
): MenuItem => ({ kind: 'item', action, label, mutates, ...extra });

const steps = (action: MenuAction, label: string): MenuSteps => ({
  kind: 'steps',
  action,
  label,
  mutates: true,
});

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Steps a port may connect to, as `connectTo` items. */
function connectItems(
  draft: FlowDraft,
  from: string,
  port: string | undefined,
  registry: NodeTypeRegistry,
): MenuItem[] {
  const source = nodeOf(draft, from);
  const usePort = port ?? (source ? registry.portsOf(source)[0] : undefined);
  if (!source || !usePort) return [];
  return draft.nodes
    .filter((n) => connectProblem(draft, from, usePort, n.id, registry) === null)
    .map((n) => item('connectTo', n.name, true, { value: `${usePort}:${n.id}` }));
}

function paneMenu(ctx: MenuContext): MenuModel {
  const { modKey: mod } = ctx;
  const shift = mod === '⌘' ? '⇧' : 'Shift+';
  return {
    title: 'Canvas',
    subtitle: `${ctx.draft.nodes.length} ${plural(ctx.draft.nodes.length, 'step', 'steps')}`,
    entries: [
      steps('addHere', 'Add step here'),
      item('paste', 'Paste', true, {
        shortcut: `${mod}V`,
        ...(ctx.canPaste ? {} : { disabled: MENU_COPY.nothingCopied }),
      }),
      item('selectAll', 'Select all', false, { shortcut: `${mod}A` }),
      SEP,
      item('arrange', 'Auto-arrange steps', true),
      item('fit', 'Fit to screen', false, { shortcut: `${shift}1` }),
      item('zoomReset', 'Zoom to 100%', false, { shortcut: `${shift}0` }),
      SEP,
      item('validate', 'Validate flow', true),
      item('testRun', 'Test run…', true),
      SEP,
      item('undo', ctx.undo ? `Undo ${ctx.undo}` : 'Undo', true, {
        shortcut: `${mod}Z`,
        ...(ctx.undo ? {} : { disabled: MENU_COPY.nothingToUndo }),
      }),
      item('redo', ctx.redo ? `Redo ${ctx.redo}` : 'Redo', true, {
        shortcut: `${mod}${shift}Z`,
        ...(ctx.redo ? {} : { disabled: MENU_COPY.nothingToRedo }),
      }),
    ],
  };
}

function stepMenu(id: string, ctx: MenuContext, registry: NodeTypeRegistry): MenuModel | null {
  const node = nodeOf(ctx.draft, id);
  if (!node) return null;
  const definition = registry.resolve(node.type);
  const mod = ctx.modKey;
  const used = ctx.usedBy(id);
  const targets = connectItems(ctx.draft, id, undefined, registry);
  if (!definition.hasInput) {
    const contract = ctx.draft.trigger.kind === 'contract';
    return {
      title: node.name,
      subtitle: `Trigger · ${node.id}`,
      entries: [
        item('openSettings', 'Edit trigger', false, { shortcut: 'Enter' }),
        {
          kind: 'sub',
          label: 'Change trigger type',
          mutates: true,
          items: TRIGGER_KINDS.map((k) =>
            item('changeTriggerKind', k.label, true, {
              value: k.value,
              ...(ctx.draft.trigger.kind === k.value ? { disabled: 'Already this type' } : {}),
            }),
          ),
        },
        ...(contract ? [item('viewSchema', 'View contract schema', false)] : []),
        SEP,
        item('testRun', 'Test run with sample…', true),
        item('copySample', 'Copy sample payload', false),
        SEP,
        steps('insertAfter', 'Insert step after'),
        SEP,
        item('delete', 'Delete step', true, {
          shortcut: 'Del',
          destructive: true,
          disabled: MENU_COPY.triggerDelete,
        }),
      ],
    };
  }
  return {
    title: node.name,
    subtitle: `${definition.label} · ${node.id}`,
    entries: [
      item('openSettings', 'Open settings', false, { shortcut: 'Enter' }),
      item('rename', 'Rename', true, { shortcut: 'F2' }),
      item('duplicate', 'Duplicate', true, { shortcut: `${mod}D` }),
      item('copy', 'Copy', false, { shortcut: `${mod}C` }),
      item('cut', 'Cut', true, { shortcut: `${mod}X` }),
      SEP,
      steps('insertAfter', 'Insert step after'),
      steps('insertBefore', 'Insert step before'),
      {
        kind: 'sub',
        label: 'Connect to',
        mutates: true,
        items: targets,
        ...(targets.length === 0 ? { disabled: MENU_COPY.noTargets } : {}),
      },
      SEP,
      item('values', 'Values this step provides', false),
      item('usedBy', `Used by ${used} later ${plural(used, 'step', 'steps')}`, false, {
        ...(used === 0 ? { disabled: MENU_COPY.notUsed } : {}),
      }),
      item('recentRuns', 'Recent runs of this flow', false),
      SEP,
      item('delete', 'Delete step', true, { shortcut: 'Del', destructive: true }),
    ],
  };
}

function edgeMenu(id: string, ctx: MenuContext, registry: NodeTypeRegistry): MenuModel | null {
  const edge = ctx.draft.edges.find((e) => e.id === id);
  if (!edge) return null;
  const source = nodeOf(ctx.draft, edge.from);
  const target = nodeOf(ctx.draft, edge.to);
  const branchable = source?.type === 'condition' || source?.type === 'approval';
  const others = source ? registry.portsOf(source).filter((p) => p !== edge.port) : [];
  return {
    title: 'Connection',
    subtitle: `${source?.name ?? edge.from} → ${target?.name ?? edge.to}${branchable ? ` (${edge.port})` : ''}`,
    entries: [
      steps('insertOnEdge', 'Insert step here'),
      {
        kind: 'sub',
        label: 'Change branch',
        mutates: true,
        items: branchable ? others.map((p) => item('changeBranch', p, true, { value: p })) : [],
        ...(branchable && others.length > 0 ? {} : { disabled: MENU_COPY.branchOnly }),
      },
      item('selectEnds', 'Select both ends', false),
      SEP,
      item('deleteEdge', 'Delete connection', true, { shortcut: 'Del', destructive: true }),
    ],
  };
}

function selectionMenu(ids: string[], ctx: MenuContext, registry: NodeTypeRegistry): MenuModel {
  const mod = ctx.modKey;
  const deletable = ids.filter((id) => {
    const node = nodeOf(ctx.draft, id);
    return node && registry.resolve(node.type).hasInput;
  }).length;
  const onlyTrigger = deletable === 0;
  return {
    title: `${ids.length} steps selected`,
    subtitle: deletable < ids.length ? 'Includes the trigger' : 'Selection',
    entries: [
      item('duplicate', 'Duplicate', true, {
        shortcut: `${mod}D`,
        ...(onlyTrigger ? { disabled: MENU_COPY.triggerDelete } : {}),
      }),
      item('copy', 'Copy', false, { shortcut: `${mod}C` }),
      item('cut', 'Cut', true, { shortcut: `${mod}X` }),
      {
        kind: 'sub',
        label: 'Align',
        mutates: true,
        items: ALIGN.map((a) => item('align', a.label, true, { value: a.value })),
      },
      item('arrangeSelection', 'Auto-arrange selection', true),
      SEP,
      item('delete', `Delete ${deletable} ${plural(deletable, 'step', 'steps')}`, true, {
        shortcut: 'Del',
        destructive: true,
        ...(onlyTrigger ? { disabled: MENU_COPY.triggerDelete } : {}),
      }),
    ],
  };
}

function portMenu(
  id: string,
  port: string,
  ctx: MenuContext,
  registry: NodeTypeRegistry,
): MenuModel | null {
  const node = nodeOf(ctx.draft, id);
  if (!node) return null;
  const connected = ctx.draft.edges.some((e) => e.from === id && e.port === port);
  const targets = connectItems(ctx.draft, id, port, registry);
  const branched = registry.portsOf(node).length > 1;
  return {
    title: branched ? `${port} branch` : 'Output',
    subtitle: node.name,
    entries: [
      steps('addOnPort', 'Add step on this branch'),
      {
        kind: 'sub',
        label: 'Connect to existing step',
        mutates: true,
        items: targets,
        ...(targets.length === 0 ? { disabled: MENU_COPY.noTargets } : {}),
      },
      item('disconnect', 'Disconnect', true, {
        ...(connected ? {} : { disabled: MENU_COPY.nothingConnected }),
      }),
    ],
  };
}

/** Drops separators at the ends and next to each other. */
function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'separator' && (out.length === 0 || out.at(-1)?.kind === 'separator')) {
      continue;
    }
    out.push(entry);
  }
  while (out.at(-1)?.kind === 'separator') out.pop();
  return out;
}

/** The menu for a target, or null when the target no longer exists. */
export function menuFor(target: MenuTarget, ctx: MenuContext): MenuModel | null {
  const registry = ctx.registry ?? nodeTypes;
  let model: MenuModel | null;
  switch (target.kind) {
    case 'pane':
      model = paneMenu(ctx);
      break;
    case 'node':
      model = stepMenu(target.id, ctx, registry);
      break;
    case 'edge':
      model = edgeMenu(target.id, ctx, registry);
      break;
    case 'nodes':
      model = selectionMenu(target.ids, ctx, registry);
      break;
    case 'port':
      model = portMenu(target.id, target.port, ctx, registry);
      break;
  }
  if (!model) return null;
  const entries = ctx.readOnly
    ? model.entries.filter((e) => e.kind === 'separator' || !e.mutates)
    : model.entries;
  return { ...model, entries: tidy(entries) };
}
