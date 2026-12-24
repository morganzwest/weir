// Flow builder store (T5.1, SPEC FR-62, FR-65, prototype build-pages §3.2, §3.3, D-143). A pure
// reducer for `useReducer`: the document (flow name and draft), a snapshot undo and redo history
// of 60 levels, the selection and the last saved state for dirty tracking. Edits that arrive in a
// burst with the same coalesce key (typing a name, nudging a step) make one undo entry.
//
// D-157 (context menus): a multi-step selection, labelled undo entries ("Undo paste"), paste of
// copied steps (new IDs, internal connections kept), inserting a step after, before or into a
// connection (the port is kept), align, auto-arrange of a selection and changing a branch.

import { edgeIdFor, FLOW_LIMITS, type FlowDraft, type FlowEdge } from '@weir/schemas';
import type { BuilderClip } from './clipboard';
import {
  type BuilderContext,
  type BuilderNode,
  type NodeTypeRegistry,
  nodeTypes,
} from './registry';

export const HISTORY_LIMIT = 60;
/** Edits with the same coalesce key closer together than this share one undo entry. */
const COALESCE_MS = 1500;
export const GRID = 20;
/** Canvas geometry (build-pages §3.2, §3.3). */
export const LAYOUT = {
  // Plain-language cards (D-306) are 260 px wide and about 110 px tall with a two-line sentence; rows are 200 px apart (D-306).
  nodeWidth: 260,
  nodeHeight: 110,
  rowGap: 200,
  columnGap: 320,
  addOffsetY: 200,
  addShiftX: 300,
  centreX: 400,
  top: 40,
  minX: 40,
  duplicateOffset: 40,
} as const;

export interface BuilderDoc {
  name: string;
  /** The flow's description (build-pages §3.5 flow panel); saved with the draft. */
  description?: string;
  draft: FlowDraft;
}

export type Selection =
  | { kind: 'node'; id: string }
  | { kind: 'edge'; id: string }
  /** Two or more steps (D-157); one step is always `node`. */
  | { kind: 'nodes'; ids: string[] }
  | null;

export type AlignTo = 'left' | 'centre' | 'right' | 'top' | 'middle' | 'bottom';

/** Where an inserted step goes (D-157). The port of the connection it splits is kept. */
export type InsertWhere =
  | { kind: 'after'; id: string; port?: string }
  | { kind: 'before'; id: string }
  | { kind: 'edge'; id: string };

export interface BuilderState {
  doc: BuilderDoc;
  past: BuilderDoc[];
  future: BuilderDoc[];
  /** What each undo and redo entry did, for `Undo paste` (D-157); parallel to past and future. */
  pastLabels: string[];
  futureLabels: string[];
  /** Key and time of the last coalescing edit; null after any other change. */
  burst: { key: string; at: number } | null;
  selection: Selection;
  /** The document as last saved or loaded, and the `draft_revision` it has (FR-65). */
  saved: { doc: BuilderDoc; revision: number };
}

export type BuilderAction =
  | { type: 'select'; selection: Selection }
  | {
      type: 'addNode';
      nodeType: string;
      context: Omit<BuilderContext, 'draft'>;
      cfg?: Record<string, unknown>;
      name?: string;
      /** Drop position (top-left, snapped). Without it the step goes after the selection. */
      position?: { x: number; y: number };
    }
  | { type: 'deleteNode'; id: string }
  | { type: 'deleteNodes'; ids: readonly string[] }
  | {
      type: 'insertNode';
      nodeType: string;
      context: Omit<BuilderContext, 'draft'>;
      where: InsertWhere;
      cfg?: Record<string, unknown>;
      name?: string;
    }
  /** Pastes copied steps at `at` (top-left of the group) or offset from where they were. */
  | {
      type: 'paste';
      clip: BuilderClip;
      at?: { x: number; y: number };
      offset?: number;
      label?: string;
    }
  | { type: 'align'; ids: readonly string[]; to: AlignTo }
  | { type: 'arrangeSelection'; ids: readonly string[] }
  | { type: 'selectAll' }
  | { type: 'changeBranch'; id: string; port: string }
  | { type: 'deleteEdge'; id: string }
  | { type: 'connect'; from: string; port: string; to: string }
  | { type: 'moveNode'; id: string; x: number; y: number; at: number }
  | { type: 'duplicateNode'; id: string }
  | { type: 'arrange' }
  | { type: 'rename'; name: string; at: number }
  | { type: 'describe'; description: string; at: number }
  | {
      type: 'updateNode';
      id: string;
      patch: { name?: string; cfg?: Record<string, unknown> };
      at: number;
      coalesceKey?: string;
    }
  /** Replaces the whole draft as one undo entry (restore a version, flow settings; T5.5). */
  | { type: 'replaceDraft'; draft: FlowDraft }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'saved'; doc: BuilderDoc; revision: number }
  | { type: 'reset'; doc: BuilderDoc; revision: number };

export function initBuilderState(doc: BuilderDoc, revision: number): BuilderState {
  return {
    doc,
    past: [],
    future: [],
    pastLabels: [],
    futureLabels: [],
    burst: null,
    selection: null,
    saved: { doc, revision },
  };
}

// ---------------------------------------------------------------------------------------------
// Queries

export const canUndo = (state: BuilderState) => state.past.length > 0;
export const canRedo = (state: BuilderState) => state.future.length > 0;
/** What Undo and Redo would undo or redo (`paste`, `delete step`), or null when nothing. */
export const undoLabel = (state: BuilderState) =>
  canUndo(state) ? (state.pastLabels.at(-1) ?? 'change') : null;
export const redoLabel = (state: BuilderState) =>
  canRedo(state) ? (state.futureLabels[0] ?? 'change') : null;

/** The step IDs a selection covers (none for a connection). */
export function selectedNodeIds(selection: Selection): string[] {
  if (selection?.kind === 'node') return [selection.id];
  if (selection?.kind === 'nodes') return [...selection.ids];
  return [];
}

/** Unsaved changes: the document differs from the last saved one. */
export function isDirty(state: BuilderState): boolean {
  if (state.doc === state.saved.doc) return false;
  return JSON.stringify(state.doc) !== JSON.stringify(state.saved.doc);
}

export const nodeOf = (draft: FlowDraft, id: string) => draft.nodes.find((n) => n.id === id);

const isTrigger = (node: BuilderNode | undefined) => node?.type === 'trigger';

/** The flow's trigger from the trigger step's cfg (T5.3); unknown kinds keep the current one. */
function triggerOf(
  cfg: Record<string, unknown>,
  current: FlowDraft['trigger'],
): FlowDraft['trigger'] {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const kind = text(cfg.kind);
  const known =
    kind === 'contract' ||
    kind === 'event' ||
    kind === 'webhook' ||
    kind === 'schedule' ||
    kind === 'flow';
  const optional = (key: 'contractId' | 'cron' | 'filter') => {
    const value = text(cfg[key]);
    return value === undefined ? {} : { [key]: value };
  };
  return {
    kind: known ? kind : current.kind,
    name: text(cfg.name) ?? '',
    ...optional('contractId'),
    ...optional('cron'),
    ...optional('filter'),
    // D-245: a "Called by a flow" trigger's input fields.
    ...(Array.isArray(cfg.fields) ? { fields: [...cfg.fields] } : {}),
  };
}

/** Why a connection may not be made (build-pages §3.3 copy), or null when it may. */
export function connectProblem(
  draft: FlowDraft,
  from: string,
  port: string,
  to: string,
  registry: NodeTypeRegistry = nodeTypes,
): string | null {
  if (from === to) return 'Cannot connect a step to itself';
  const target = nodeOf(draft, to);
  const source = nodeOf(draft, from);
  if (!source || !target) return 'That step no longer exists';
  if (!registry.resolve(target.type).hasInput) return 'The trigger has no input';
  if (!registry.portsOf(source).includes(port)) return 'That port does not exist on this step';
  return null;
}

/** Lowest free `n{i}` (build-pages §3.2). */
export function nextNodeId(draft: FlowDraft): string {
  const used = new Set(draft.nodes.map((n) => n.id));
  let i = 1;
  while (used.has(`n${i}`)) i += 1;
  return `n${i}`;
}

const snap = (value: number) => Math.max(0, Math.round(value / GRID) * GRID);

const overlaps = (draft: FlowDraft, x: number, y: number) =>
  draft.nodes.some(
    (n) => Math.abs(n.x - x) < LAYOUT.nodeWidth && Math.abs(n.y - y) < LAYOUT.nodeHeight + 20,
  );

/** First output port of a step with no connection yet. */
function firstFreePort(draft: FlowDraft, node: BuilderNode, registry: NodeTypeRegistry) {
  const used = new Set<string>(draft.edges.filter((e) => e.from === node.id).map((e) => e.port));
  return registry.portsOf(node).find((port) => !used.has(port));
}

// ---------------------------------------------------------------------------------------------
// Document edits (pure; each returns the same draft when nothing changes)

function withEdge(draft: FlowDraft, from: string, port: string, to: string): FlowDraft {
  // One edge per output port: connecting replaces the port's edge (build-pages §3.3).
  const edges = draft.edges.filter((e) => !(e.from === from && e.port === port));
  const edge = { id: edgeIdFor(from, to, port), from, to, port: port as FlowEdge['port'] };
  return { ...draft, edges: [...edges, edge] };
}

/** Layered auto-arrange (build-pages §3.3): rows by BFS depth from the trigger. */
function arrange(draft: FlowDraft): FlowDraft {
  const trigger = draft.nodes.find((n) => n.type === 'trigger');
  const depth = new Map<string, number>();
  const rows: string[][] = [];
  if (trigger) {
    depth.set(trigger.id, 0);
    const queue = [trigger.id];
    while (queue.length > 0) {
      const id = queue.shift() as string;
      const d = depth.get(id) as number;
      const row = rows[d] ?? [];
      row.push(id);
      rows[d] = row;
      for (const edge of draft.edges) {
        if (edge.from === id && !depth.has(edge.to)) {
          depth.set(edge.to, d + 1);
          queue.push(edge.to);
        }
      }
    }
  }
  const unreachable = draft.nodes.filter((n) => !depth.has(n.id)).map((n) => n.id);
  if (unreachable.length > 0) rows.push(unreachable);
  const place = new Map<string, { x: number; y: number }>();
  rows.forEach((row, d) => {
    const width = (row.length - 1) * LAYOUT.columnGap;
    row.forEach((id, i) => {
      place.set(id, {
        x: LAYOUT.centreX - width / 2 + i * LAYOUT.columnGap,
        y: LAYOUT.top + d * LAYOUT.rowGap,
      });
    });
  });
  const minX = Math.min(...[...place.values()].map((p) => p.x));
  const shift = Number.isFinite(minX) && minX < LAYOUT.minX ? LAYOUT.minX - minX : 0;
  const nodes = draft.nodes.map((n) => {
    const p = place.get(n.id) as { x: number; y: number };
    const x = p.x + shift;
    return n.x === x && n.y === p.y ? n : { ...n, x, y: p.y };
  });
  return nodes.every((n, i) => n === draft.nodes[i]) ? draft : { ...draft, nodes };
}

function removeNode(draft: FlowDraft, id: string): FlowDraft {
  const node = nodeOf(draft, id);
  if (!node || isTrigger(node)) return draft;
  return {
    ...draft,
    nodes: draft.nodes
      .filter((n) => n.id !== id)
      // Conditions that read the deleted step lose their source (build-pages §3.3).
      .map((n) =>
        n.type === 'condition' && n.cfg.stepNodeId === id
          ? { ...n, cfg: { ...n.cfg, stepNodeId: '' } }
          : n,
      ),
    edges: draft.edges.filter((e) => e.from !== id && e.to !== id),
  };
}

/** Steps reachable from `start` (itself included), never passing through `stop`. */
function downstreamOf(draft: FlowDraft, start: string, stop?: string): Set<string> {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    for (const edge of draft.edges) {
      if (edge.from === id && edge.to !== stop && !seen.has(edge.to)) {
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return seen;
}

const shiftDown = (draft: FlowDraft, ids: ReadonlySet<string>): FlowDraft => ({
  ...draft,
  nodes: draft.nodes.map((n) => (ids.has(n.id) ? { ...n, y: n.y + LAYOUT.rowGap } : n)),
});

/**
 * Inserts a new step (D-157). Into a connection: the step takes the place of the connection's
 * target, keeps the connection's port and leads on to the target, which moves down with what
 * follows it. After a step: on the given port (or its first free one), splitting that port's
 * connection if it has one. Before a step: every connection into it now goes to the new step.
 */
function insertNode(
  draft: FlowDraft,
  action: Extract<BuilderAction, { type: 'insertNode' }>,
): { draft: FlowDraft; id: string } | null {
  const def = nodeTypes.get(action.nodeType);
  if (!def?.hasInput || draft.nodes.length >= FLOW_LIMITS.maxNodes) return null;
  const id = nextNodeId(draft);
  const make = (x: number, y: number): BuilderNode => ({
    id,
    type: action.nodeType as BuilderNode['type'],
    name: (action.name ?? def.label).slice(0, FLOW_LIMITS.nodeNameMax),
    x: snap(x),
    y: snap(y),
    cfg: action.cfg ?? def.defaultCfg({ ...action.context, draft }),
  });
  const { where } = action;

  // The connection to split, if any: from a port of `from` to `to`.
  let split: { from: string; port: string; to: string } | null = null;
  let after: { from: string; port: string } | null = null;
  if (where.kind === 'edge') {
    const edge = draft.edges.find((e) => e.id === where.id);
    if (!edge) return null;
    split = { from: edge.from, port: edge.port, to: edge.to };
  } else if (where.kind === 'after') {
    const source = nodeOf(draft, where.id);
    if (!source) return null;
    const port =
      where.port ?? firstFreePort(draft, source, nodeTypes) ?? nodeTypes.portsOf(source)[0];
    if (!port || !nodeTypes.portsOf(source).includes(port)) return null;
    const edge = draft.edges.find((e) => e.from === source.id && e.port === port);
    if (edge) split = { from: source.id, port, to: edge.to };
    else after = { from: source.id, port };
  }

  if (after) {
    const source = nodeOf(draft, after.from) as BuilderNode;
    let x = source.x;
    const y = source.y + LAYOUT.rowGap;
    while (overlaps(draft, x, y)) x += LAYOUT.addShiftX;
    const next = { ...draft, nodes: [...draft.nodes, make(x, y)] };
    return { draft: withEdge(next, after.from, after.port, id), id };
  }

  const target = nodeOf(draft, split ? split.to : where.id);
  if (!target || isTrigger(target)) return null;
  const node = make(target.x, target.y);
  const outPort = def.ports(node)[0];
  let next = shiftDown(draft, downstreamOf(draft, target.id, split?.from));
  next = { ...next, nodes: [...next.nodes, node] };
  if (split) {
    next = {
      ...next,
      edges: next.edges.filter((e) => !(e.from === split.from && e.port === split.port)),
    };
    next = withEdge(next, split.from, split.port, id);
  } else {
    for (const edge of draft.edges.filter((e) => e.to === target.id)) {
      next = withEdge(next, edge.from, edge.port, id);
    }
  }
  if (outPort) next = withEdge(next, id, outPort, target.id);
  return { draft: next, id };
}

/** `Name (copy)`, `Name (copy 2)`, ... the first name no step in `taken` has. */
function freeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  for (let i = 1; ; i += 1) {
    const suffix = i === 1 ? ' (copy)' : ` (copy ${i})`;
    const candidate = `${name.slice(0, FLOW_LIMITS.nodeNameMax - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Pastes copied steps (D-157): new IDs, unique names, the connections between them kept (with
 * conditions that read a copied step pointing at its copy), and placed with the group's top-left
 * at `at` or `offset` from where they were. Triggers and unknown types are skipped. Null when
 * there is nothing to paste or it would pass the step limit.
 */
function pasteClip(
  draft: FlowDraft,
  clip: BuilderClip,
  at?: { x: number; y: number },
  offset: number = LAYOUT.duplicateOffset,
): { draft: FlowDraft; ids: string[] } | null {
  const copied = clip.nodes.filter((n) => nodeTypes.get(n.type)?.hasInput);
  if (copied.length === 0 || draft.nodes.length + copied.length > FLOW_LIMITS.maxNodes) return null;
  const minX = Math.min(...copied.map((n) => n.x));
  const minY = Math.min(...copied.map((n) => n.y));
  const dx = at ? snap(at.x) - minX : offset;
  const dy = at ? snap(at.y) - minY : offset;
  const ids = new Map<string, string>();
  const names = new Set(draft.nodes.map((n) => n.name));
  let next: FlowDraft = draft;
  for (const node of copied) {
    const id = nextNodeId(next);
    ids.set(node.id, id);
    const name = freeName(node.name, names);
    names.add(name);
    next = {
      ...next,
      nodes: [
        ...next.nodes,
        {
          ...node,
          id,
          name,
          x: Math.max(0, node.x + dx),
          y: Math.max(0, node.y + dy),
          cfg: structuredClone(node.cfg),
        },
      ],
    };
  }
  const pasted = new Set(ids.values());
  next = {
    ...next,
    nodes: next.nodes.map((n) => {
      if (!pasted.has(n.id) || n.type !== 'condition') return n;
      const source = typeof n.cfg.stepNodeId === 'string' ? ids.get(n.cfg.stepNodeId) : undefined;
      return source ? { ...n, cfg: { ...n.cfg, stepNodeId: source } } : n;
    }),
  };
  for (const edge of clip.edges) {
    const from = ids.get(edge.from);
    const to = ids.get(edge.to);
    const source = from ? nodeOf(next, from) : undefined;
    if (from && to && source && nodeTypes.portsOf(source).includes(edge.port)) {
      next = withEdge(next, from, edge.port, to);
    }
  }
  return { draft: next, ids: [...ids.values()] };
}

/** Lines steps up on one side or centre line (D-157). Steps are all the same size. */
function align(draft: FlowDraft, ids: readonly string[], to: AlignTo): FlowDraft {
  const chosen = draft.nodes.filter((n) => ids.includes(n.id));
  if (chosen.length < 2) return draft;
  const xs = chosen.map((n) => n.x);
  const ys = chosen.map((n) => n.y);
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const value = {
    left: Math.min(...xs),
    centre: snap(mean(xs)),
    right: Math.max(...xs),
    top: Math.min(...ys),
    middle: snap(mean(ys)),
    bottom: Math.max(...ys),
  }[to];
  const axis = to === 'left' || to === 'centre' || to === 'right' ? 'x' : 'y';
  const nodes = draft.nodes.map((n) =>
    ids.includes(n.id) && n[axis] !== value ? { ...n, [axis]: value } : n,
  );
  return nodes.every((n, i) => n === draft.nodes[i]) ? draft : { ...draft, nodes };
}

/**
 * Layered auto-arrange of some steps only (D-157): rows by depth from the selected steps nothing
 * selected leads into, centred on where the selection was, starting at its top.
 */
function arrangeSubset(draft: FlowDraft, ids: readonly string[]): FlowDraft {
  const chosen = draft.nodes.filter((n) => ids.includes(n.id));
  if (chosen.length < 2) return draft;
  const inside = new Set(chosen.map((n) => n.id));
  const edges = draft.edges.filter((e) => inside.has(e.from) && inside.has(e.to));
  const depth = new Map<string, number>();
  const roots = chosen.filter((n) => !edges.some((e) => e.to === n.id)).map((n) => n.id);
  const queue = roots.length > 0 ? [...roots] : [chosen[0]?.id as string];
  for (const id of queue) depth.set(id, 0);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    for (const edge of edges) {
      if (edge.from === id && !depth.has(edge.to)) {
        depth.set(edge.to, (depth.get(id) as number) + 1);
        queue.push(edge.to);
      }
    }
  }
  const rows: string[][] = [];
  for (const node of chosen) {
    const d = depth.get(node.id) ?? Math.max(0, ...depth.values()) + 1;
    rows[d] = [...(rows[d] ?? []), node.id];
  }
  const minX = Math.min(...chosen.map((n) => n.x));
  const maxX = Math.max(...chosen.map((n) => n.x));
  const top = Math.min(...chosen.map((n) => n.y));
  const centre = (minX + maxX) / 2;
  const place = new Map<string, { x: number; y: number }>();
  rows
    .filter((row) => row !== undefined)
    .forEach((row, d) => {
      const width = (row.length - 1) * LAYOUT.columnGap;
      row.forEach((id, i) => {
        place.set(id, {
          x: snap(centre - width / 2 + i * LAYOUT.columnGap),
          y: top + d * LAYOUT.rowGap,
        });
      });
    });
  const nodes = draft.nodes.map((n) => {
    const p = place.get(n.id);
    return !p || (n.x === p.x && n.y === p.y) ? n : { ...n, x: p.x, y: p.y };
  });
  return nodes.every((n, i) => n === draft.nodes[i]) ? draft : { ...draft, nodes };
}

// ---------------------------------------------------------------------------------------------
// Reducer

function commit(
  state: BuilderState,
  label: string,
  doc: BuilderDoc,
  selection: Selection = state.selection,
  burst?: { key: string; at: number },
): BuilderState {
  if (doc === state.doc) return selection === state.selection ? state : { ...state, selection };
  const joins =
    burst !== undefined &&
    state.burst !== null &&
    state.burst.key === burst.key &&
    burst.at - state.burst.at < COALESCE_MS;
  const past = joins ? state.past : [...state.past, state.doc].slice(-HISTORY_LIMIT);
  const pastLabels = joins ? state.pastLabels : [...state.pastLabels, label].slice(-HISTORY_LIMIT);
  return {
    ...state,
    doc,
    past,
    pastLabels,
    future: [],
    futureLabels: [],
    burst: burst ?? null,
    selection,
  };
}

/** A selection of these steps: none, one (`node`) or several (`nodes`). */
function selectionOf(ids: readonly string[]): Selection {
  if (ids.length === 0) return null;
  if (ids.length === 1) return { kind: 'node', id: ids[0] as string };
  return { kind: 'nodes', ids: [...ids] };
}

const withDraft = (state: BuilderState, draft: FlowDraft): BuilderDoc =>
  draft === state.doc.draft ? state.doc : { ...state.doc, draft };

/** Keeps the selection only if what it points at still exists. */
function validSelection(doc: BuilderDoc, selection: Selection): Selection {
  if (!selection) return null;
  if (selection.kind === 'node') return nodeOf(doc.draft, selection.id) ? selection : null;
  if (selection.kind === 'nodes') {
    const ids = selection.ids.filter((id) => nodeOf(doc.draft, id));
    return ids.length === selection.ids.length ? selection : selectionOf(ids);
  }
  return doc.draft.edges.some((e) => e.id === selection.id) ? selection : null;
}

export function builderReducer(state: BuilderState, action: BuilderAction): BuilderState {
  const { draft } = state.doc;
  switch (action.type) {
    case 'select':
      return { ...state, selection: validSelection(state.doc, action.selection) };

    case 'addNode': {
      const def = nodeTypes.get(action.nodeType);
      if (!def?.hasInput || draft.nodes.length >= FLOW_LIMITS.maxNodes) return state;
      const id = nextNodeId(draft);
      const context: BuilderContext = { ...action.context, draft };
      const selected =
        state.selection?.kind === 'node' ? nodeOf(draft, state.selection.id) : undefined;
      let x: number;
      let y: number;
      if (action.position) {
        x = snap(action.position.x);
        y = snap(action.position.y);
      } else if (selected) {
        x = selected.x;
        y = selected.y + LAYOUT.addOffsetY;
        while (overlaps(draft, x, y)) x += LAYOUT.addShiftX;
      } else {
        x = LAYOUT.centreX;
        y = draft.nodes.length === 0 ? LAYOUT.top : Math.max(...draft.nodes.map((n) => n.y)) + 140;
      }
      const node: BuilderNode = {
        id,
        type: action.nodeType as BuilderNode['type'],
        name: (action.name ?? def.label).slice(0, FLOW_LIMITS.nodeNameMax),
        x,
        y,
        cfg: action.cfg ?? def.defaultCfg(context),
      };
      let next: FlowDraft = { ...draft, nodes: [...draft.nodes, node] };
      if (!action.position && selected) {
        const port = firstFreePort(draft, selected, nodeTypes);
        if (port) next = withEdge(next, selected.id, port, id);
      }
      return commit(state, 'add step', withDraft(state, next), { kind: 'node', id });
    }

    case 'deleteNode': {
      const next = removeNode(draft, action.id);
      const doc = withDraft(state, next);
      return commit(state, 'delete step', doc, validSelection(doc, state.selection));
    }

    case 'deleteNodes': {
      const next = action.ids.reduce(removeNode, draft);
      const doc = withDraft(state, next);
      const removed = draft.nodes.length - next.nodes.length;
      const label = removed === 1 ? 'delete step' : `delete ${removed} steps`;
      return commit(state, label, doc, validSelection(doc, state.selection));
    }

    case 'insertNode': {
      const result = insertNode(draft, action);
      if (!result) return state;
      return commit(state, 'insert step', withDraft(state, result.draft), {
        kind: 'node',
        id: result.id,
      });
    }

    case 'paste': {
      const result = pasteClip(draft, action.clip, action.at, action.offset);
      if (!result) return state;
      return commit(
        state,
        action.label ?? 'paste',
        withDraft(state, result.draft),
        selectionOf(result.ids),
      );
    }

    case 'align': {
      const next = align(draft, action.ids, action.to);
      return commit(state, 'align steps', withDraft(state, next));
    }

    case 'arrangeSelection':
      return commit(
        state,
        'auto-arrange selection',
        withDraft(state, arrangeSubset(draft, action.ids)),
      );

    case 'selectAll':
      return { ...state, selection: selectionOf(draft.nodes.map((n) => n.id)) };

    case 'changeBranch': {
      const edge = draft.edges.find((e) => e.id === action.id);
      const source = edge ? nodeOf(draft, edge.from) : undefined;
      if (!edge || !source || edge.port === action.port) return state;
      if (!nodeTypes.portsOf(source).includes(action.port)) return state;
      const rest = { ...draft, edges: draft.edges.filter((e) => e.id !== edge.id) };
      const next = withEdge(rest, edge.from, action.port, edge.to);
      const id = edgeIdFor(edge.from, edge.to, action.port);
      return commit(state, 'change branch', withDraft(state, next), { kind: 'edge', id });
    }

    case 'deleteEdge': {
      if (!draft.edges.some((e) => e.id === action.id)) return state;
      const doc = withDraft(state, {
        ...draft,
        edges: draft.edges.filter((e) => e.id !== action.id),
      });
      return commit(state, 'delete connection', doc, validSelection(doc, state.selection));
    }

    case 'connect': {
      if (connectProblem(draft, action.from, action.port, action.to)) return state;
      const existing = draft.edges.find((e) => e.from === action.from && e.port === action.port);
      if (existing?.to === action.to) return state;
      return commit(
        state,
        'connect steps',
        withDraft(state, withEdge(draft, action.from, action.port, action.to)),
      );
    }

    case 'moveNode': {
      const node = nodeOf(draft, action.id);
      if (!node) return state;
      const x = snap(action.x);
      const y = snap(action.y);
      if (node.x === x && node.y === y) return state;
      const nodes = draft.nodes.map((n) => (n.id === action.id ? { ...n, x, y } : n));
      return commit(state, 'move step', withDraft(state, { ...draft, nodes }), state.selection, {
        key: `move:${action.id}`,
        at: action.at,
      });
    }

    case 'duplicateNode': {
      const node = nodeOf(draft, action.id);
      if (!node || isTrigger(node) || draft.nodes.length >= FLOW_LIMITS.maxNodes) return state;
      const id = nextNodeId(draft);
      const suffix = ' (copy)';
      const copy: BuilderNode = {
        ...node,
        id,
        name: `${node.name.slice(0, FLOW_LIMITS.nodeNameMax - suffix.length)}${suffix}`,
        x: node.x + LAYOUT.duplicateOffset,
        y: node.y + LAYOUT.duplicateOffset,
        cfg: structuredClone(node.cfg),
      };
      return commit(
        state,
        'duplicate step',
        withDraft(state, { ...draft, nodes: [...draft.nodes, copy] }),
        { kind: 'node', id },
      );
    }

    case 'arrange':
      return commit(state, 'auto-arrange', withDraft(state, arrange(draft)));

    case 'rename':
      if (action.name === state.doc.name) return state;
      return commit(state, 'rename flow', { ...state.doc, name: action.name }, state.selection, {
        key: 'name',
        at: action.at,
      });

    case 'describe':
      if (action.description === (state.doc.description ?? '')) return state;
      return commit(
        state,
        'edit description',
        { ...state.doc, description: action.description },
        state.selection,
        { key: 'description', at: action.at },
      );

    case 'updateNode': {
      const node = nodeOf(draft, action.id);
      if (!node) return state;
      const updated = {
        ...node,
        ...(action.patch.name === undefined
          ? {}
          : { name: action.patch.name.slice(0, FLOW_LIMITS.nodeNameMax) }),
        ...(action.patch.cfg === undefined ? {} : { cfg: action.patch.cfg }),
      };
      const nodes = draft.nodes.map((n) => (n.id === action.id ? updated : n));
      // The trigger step's cfg mirrors the flow's trigger (SPEC §6.3), so edits keep them equal.
      const trigger =
        node.type === 'trigger' && action.patch.cfg !== undefined
          ? triggerOf(action.patch.cfg, draft.trigger)
          : draft.trigger;
      return commit(
        state,
        action.patch.name !== undefined && action.patch.cfg === undefined
          ? 'rename step'
          : 'edit step',
        withDraft(state, { ...draft, trigger, nodes }),
        state.selection,
        action.coalesceKey
          ? { key: `node:${action.id}:${action.coalesceKey}`, at: action.at }
          : undefined,
      );
    }

    case 'replaceDraft': {
      const doc = withDraft(state, action.draft);
      return commit(state, 'flow change', doc, validSelection(doc, state.selection));
    }

    case 'undo': {
      const previous = state.past.at(-1);
      if (!previous) return state;
      return {
        ...state,
        doc: previous,
        past: state.past.slice(0, -1),
        future: [state.doc, ...state.future].slice(0, HISTORY_LIMIT),
        pastLabels: state.pastLabels.slice(0, -1),
        futureLabels: [state.pastLabels.at(-1) ?? 'change', ...state.futureLabels].slice(
          0,
          HISTORY_LIMIT,
        ),
        burst: null,
        selection: validSelection(previous, state.selection),
      };
    }

    case 'redo': {
      const [next, ...rest] = state.future;
      if (!next) return state;
      return {
        ...state,
        doc: next,
        past: [...state.past, state.doc].slice(-HISTORY_LIMIT),
        future: rest,
        pastLabels: [...state.pastLabels, state.futureLabels[0] ?? 'change'].slice(-HISTORY_LIMIT),
        futureLabels: state.futureLabels.slice(1),
        burst: null,
        selection: validSelection(next, state.selection),
      };
    }

    case 'saved':
      // The document sent to the server is now the saved one; edits made while saving stay dirty.
      return { ...state, burst: null, saved: { doc: action.doc, revision: action.revision } };

    case 'reset':
      return initBuilderState(action.doc, action.revision);
  }
}
