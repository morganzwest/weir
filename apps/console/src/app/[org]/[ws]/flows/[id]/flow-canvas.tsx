'use client';

// The flow canvas (T5.2, SPEC FR-62, prototype build-pages §3.3) on React Flow. The draft in the
// builder store is the source of truth: React Flow gets nodes and edges derived from it, keeps
// only what it needs between store updates (measurements, the position of a step being dragged),
// and reports selection, moves and connections back as store actions. Deleting goes through the
// builder's shortcuts, so React Flow's own delete key is off.
//
// D-157: right-click menus for the canvas, steps, the trigger, connections, output ports and
// multi-step selections (canvas-menu.tsx), also opened with Shift+F10 or the ContextMenu key for
// the focused step or connection. The browser's own menu never shows inside the canvas. Shift and
// Ctrl or Cmd click add steps to the selection; Shift drag draws a selection box.
//
// T5.7: the live traffic overlay sets each step's badge and pulses the connections running runs
// are crossing. The fit keeps clear of the canvas tools at the bottom.

import '@xyflow/react/dist/base.css';
import { Button, cn } from '@weir/ui';
import {
  Background,
  BackgroundVariant,
  type Connection,
  type EdgeChangeset,
  MarkerType,
  type NodeChangeset,
  ReactFlow,
  useConnectionStore,
  useReactFlow,
  useViewport,
} from '@xyflow/react';
import { Layers, Maximize, Redo2, Undo2, ZoomIn, ZoomOut } from 'lucide-react';
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type MenuAction,
  type MenuContext,
  type MenuTarget,
  menuFor,
} from '../../../../../lib/flow-builder/context-menu';
import { plainSentence, portWord } from '../../../../../lib/flow-builder/plain-sentence';
import {
  type BuilderContext,
  nodeTypes,
  type PaletteEntry,
} from '../../../../../lib/flow-builder/registry';
import {
  GRID,
  LAYOUT,
  type Selection,
  selectedNodeIds,
} from '../../../../../lib/flow-builder/state';
import type { TrafficBadge } from '../../../../../lib/flow-builder/traffic';
import { BUILDER_COPY } from './builder-copy';
import { CanvasMenu, type OpenMenu } from './canvas-menu';
import { FlowStepEdge, type StepEdge } from './flow-edge';
import { FlowStepNode, type StepNode } from './flow-node';
import { PALETTE_MIME } from './step-palette';

const NODE_TYPES = { step: FlowStepNode };
const EDGE_TYPES = { step: FlowStepEdge };
const ZOOM = { min: 0.5, max: 1.5, step: 0.1, fitMax: 1 } as const;
/** Fit to screen: the extra bottom padding keeps steps clear of the canvas tools and the hint. */
export const FIT_VIEW = {
  minZoom: ZOOM.min,
  maxZoom: ZOOM.fitMax,
  padding: { top: '40px', right: '40px', bottom: '88px', left: '40px' },
} as const;
const MULTI_SELECT_KEYS = ['Shift', 'Meta', 'Control'];

export interface FlowCanvasProps {
  context: BuilderContext;
  selection: Selection;
  readOnly: boolean;
  /** Steps with validation errors: red border (T5.5); a map also gives each step's first error message (D-306). */
  errorNodeIds?: ReadonlySet<string> | ReadonlyMap<string, string>;
  modKey: string;
  canUndo: boolean;
  canRedo: boolean;
  /** Live traffic badges by step ID, and the connections running runs are crossing (T5.7). */
  liveBadges?: ReadonlyMap<string, TrafficBadge>;
  hotEdges?: ReadonlySet<string>;
  onSelect: (selection: Selection) => void;
  onMove: (id: string, x: number, y: number) => void;
  onConnect: (from: string, port: string, to: string) => void;
  onDropEntry: (key: string, position: { x: number; y: number }) => void;
  onUndo: () => void;
  onRedo: () => void;
  onArrange: () => void;
  /** Palette entries for the menus' step submenus (D-157). */
  entries: readonly PaletteEntry[];
  /** What the menus need from the builder, read when a menu opens. */
  menuContext: () => Pick<MenuContext, 'canPaste' | 'undo' | 'redo' | 'usedBy'>;
  onMenuAction: (action: MenuAction, target: MenuTarget, value?: string) => void;
  /** The step being renamed in place (F2), and where the new name goes (null cancels). */
  renamingId: string | null;
  onRenamed: (id: string, name: string | null) => void;
}

/** What a right-click or the menu key at this element is for, or null outside the canvas. */
function targetAt(
  element: Element,
  selection: Selection,
  pane: () => { x: number; y: number },
): MenuTarget | null {
  const port = element.closest('.react-flow__handle.source');
  const portNode = port?.getAttribute('data-nodeid');
  const portId = port?.getAttribute('data-handleid');
  if (portNode && portId) return { kind: 'port', id: portNode, port: portId };
  const selected = selectedNodeIds(selection);
  const node = element.closest('.react-flow__node')?.getAttribute('data-id');
  if (node) {
    return selected.length > 1 && selected.includes(node)
      ? { kind: 'nodes', ids: selected }
      : { kind: 'node', id: node };
  }
  if (element.closest('.react-flow__nodesselection') && selected.length > 1) {
    return { kind: 'nodes', ids: selected };
  }
  const edge = element.closest('.react-flow__edge')?.getAttribute('data-id');
  if (edge) return { kind: 'edge', id: edge };
  if (element.closest('.react-flow')) return { kind: 'pane', point: pane() };
  return null;
}

function deriveNodes(
  context: BuilderContext,
  selection: Selection,
  readOnly: boolean,
  previous: readonly StepNode[],
  errorNodeIds?: ReadonlySet<string> | ReadonlyMap<string, string>,
  renaming?: { id: string | null; onDone: (id: string, name: string | null) => void },
  liveBadges?: ReadonlyMap<string, TrafficBadge>,
): StepNode[] {
  const before = new Map(previous.map((n) => [n.id, n]));
  const selectedIds = new Set(selectedNodeIds(selection));
  return context.draft.nodes.map((node) => {
    const definition = nodeTypes.resolve(node.type);
    const live = liveBadges?.get(node.id);
    const selected = selectedIds.has(node.id);
    const prior = before.get(node.id);
    return {
      id: node.id,
      type: 'step',
      position: prior?.dragging ? prior.position : { x: node.x, y: node.y },
      ...(prior?.measured ? { measured: prior.measured } : {}),
      ...(prior?.dragging ? { dragging: true } : {}),
      selected,
      draggable: !readOnly,
      deletable: false,
      ariaRole: 'button',
      // The accessible name comes from the node's content (`{Type label}: {name}`, flow-node.tsx).
      domAttributes: { 'aria-pressed': selected },
      data: {
        definition,
        name: node.name,
        summary: definition.summary(node, context),
        sentence: plainSentence(node, context),
        ports: definition.ports(node),
        hasError: errorNodeIds?.has(node.id) ?? false,
        ...(errorNodeIds instanceof Map && errorNodeIds.get(node.id)
          ? { issue: errorNodeIds.get(node.id) as string }
          : {}),
        ...(live ? { live } : {}),
        readOnly,
        ...(renaming && renaming.id === node.id
          ? { onRenamed: (name: string | null) => renaming.onDone(node.id, name) }
          : {}),
      },
    };
  });
}

export function FlowCanvas(props: FlowCanvasProps) {
  const { context, selection, readOnly, modKey, errorNodeIds, liveBadges, hotEdges } = props;
  const { draft } = context;
  const flow = useReactFlow<StepNode, StepEdge>();
  const { zoom } = useViewport();
  const armed = useConnectionStore((s) => s.connectionClickStartHandle !== null);

  // React Flow's working copy of the nodes, re-derived whenever the draft or selection changes.
  const { renamingId, onRenamed } = props;
  const onRenamedRef = useRef(onRenamed);
  onRenamedRef.current = onRenamed;
  const renaming = useMemo(
    () => ({
      id: renamingId,
      onDone: (id: string, name: string | null) => onRenamedRef.current(id, name),
    }),
    [renamingId],
  );
  const [rfNodes, setRfNodes] = useState<StepNode[]>(() =>
    deriveNodes(context, selection, readOnly, [], errorNodeIds, renaming, liveBadges),
  );
  const [derivedFrom, setDerivedFrom] = useState({
    context,
    selection,
    readOnly,
    errorNodeIds,
    renaming,
    liveBadges,
  });
  if (
    derivedFrom.context !== context ||
    derivedFrom.selection !== selection ||
    derivedFrom.readOnly !== readOnly ||
    derivedFrom.errorNodeIds !== errorNodeIds ||
    derivedFrom.renaming !== renaming ||
    derivedFrom.liveBadges !== liveBadges
  ) {
    setDerivedFrom({ context, selection, readOnly, errorNodeIds, renaming, liveBadges });
    setRfNodes(
      deriveNodes(context, selection, readOnly, rfNodes, errorNodeIds, renaming, liveBadges),
    );
  }

  const [section, setSection] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<(OpenMenu & { target: MenuTarget }) | null>(null);
  const menuCount = useRef(0);
  const openMenu = (
    element: Element,
    at: { x: number; y: number },
    returnFocus: HTMLElement | null,
  ) => {
    const target = targetAt(element, selection, () => flow.screenToFlowPosition(at));
    if (!target) return;
    const model = menuFor(target, { ...props.menuContext(), draft, readOnly, modKey });
    if (!model || model.entries.length === 0) {
      setMenu(null);
      return;
    }
    // The menu acts on what it was opened for, so that becomes the selection.
    if (target.kind === 'node') props.onSelect({ kind: 'node', id: target.id });
    if (target.kind === 'edge') props.onSelect({ kind: 'edge', id: target.id });
    menuCount.current += 1;
    setMenu({ ...at, model, target, returnFocus, key: menuCount.current });
  };

  const onContextMenu = (event: MouseEvent) => {
    // Never the browser's menu inside the canvas.
    event.preventDefault();
    openMenu(event.target as Element, { x: event.clientX, y: event.clientY }, null);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const element = event.target as HTMLElement;
    if (!element.closest('.react-flow')) return;
    event.preventDefault();
    const own = element.closest('.react-flow__node, .react-flow__edge') ? element : null;
    const box = (own ?? element.closest('.react-flow') ?? element).getBoundingClientRect();
    const at = own
      ? { x: box.left + Math.min(24, box.width / 2), y: box.top + box.height / 2 }
      : { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    openMenu(element, at, element);
  };

  const edges = useMemo<StepEdge[]>(() => {
    const nameOf = (id: string) => draft.nodes.find((n) => n.id === id)?.name ?? id;
    return draft.edges.map((edge) => {
      const from = draft.nodes.find((n) => n.id === edge.from);
      const branched = from ? nodeTypes.portsOf(from).length > 1 : false;
      return {
        id: edge.id,
        type: 'step',
        source: edge.from,
        target: edge.to,
        sourceHandle: edge.port,
        targetHandle: 'in',
        selected: selection?.kind === 'edge' && selection.id === edge.id,
        deletable: false,
        ariaRole: 'button',
        domAttributes: { 'aria-pressed': selection?.kind === 'edge' && selection.id === edge.id },
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        ariaLabel: `Connection from ${nameOf(edge.from)} to ${nameOf(edge.to)}${branched ? ` (${edge.port})` : ''}`,
        data: {
          port: edge.port,
          label: branched ? portWord(edge.port) : null,
          ...(hotEdges?.has(edge.id) ? { hot: true } : {}),
        },
      };
    });
  }, [draft, selection, hotEdges]);

  const onNodesChange = (changes: NodeChangeset<StepNode>) => {
    const next = changes.applyTo(rfNodes);
    setRfNodes(next);
    const all = changes.toArray();
    // Any select change, selecting or deselecting (Ctrl click on a selected step), sets the store
    // selection from what React Flow now marks selected: one step or, with Shift or Ctrl or a
    // selection box, several (D-157). A deselect that leaves nothing selected while a connection
    // is selected keeps the connection.
    if (all.some((change) => change.type === 'select')) {
      const ids = next.filter((n) => n.selected).map((n) => n.id);
      if (ids.length > 1) props.onSelect({ kind: 'nodes', ids });
      else if (ids.length === 1) props.onSelect({ kind: 'node', id: ids[0] as string });
      else if (selection?.kind !== 'edge') props.onSelect(null);
    }
    for (const change of all) {
      if (change.type === 'position' && change.position && !change.dragging) {
        // A finished drag or a keyboard nudge: one store move (a burst is one undo entry).
        props.onMove(change.id, change.position.x, change.position.y);
      }
    }
  };

  const onEdgesChange = (changes: EdgeChangeset<StepEdge>) => {
    for (const change of changes.toArray()) {
      if (change.type === 'select' && change.selected) {
        props.onSelect({ kind: 'edge', id: change.id });
      }
    }
  };

  const onConnect = (connection: Connection) => {
    if (!connection.sourceHandle) return;
    props.onConnect(connection.source, connection.sourceHandle, connection.target);
  };

  const onDragOver = (event: DragEvent) => {
    if (readOnly || !event.dataTransfer.types.includes(PALETTE_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onDrop = (event: DragEvent) => {
    const key = event.dataTransfer.getData(PALETTE_MIME);
    if (readOnly || !key) return;
    event.preventDefault();
    const point = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    // The step is centred on the pointer (build-pages §3.2).
    props.onDropEntry(key, {
      x: point.x - LAYOUT.nodeWidth / 2,
      y: point.y - LAYOUT.nodeHeight / 2,
    });
  };

  const zoomBy = (delta: number) => {
    const next = Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round((zoom + delta) * 10) / 10));
    void flow.zoomTo(next, { duration: 150 });
  };

  return (
    <section
      aria-label="Canvas"
      className="relative h-full min-h-0 flex-1 bg-muted/30"
      ref={setSection}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
    >
      <ReactFlow<StepNode, StepEdge>
        // D-197: no attribution badge on the canvas (the owner's call; supersedes D-149's note).
        proOptions={{ hideAttribution: true }}
        // Focusable so Shift+F10 or the menu key opens the canvas menu (D-157).
        aria-label="Flow canvas"
        tabIndex={0}
        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        nodes={rfNodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onPaneClick={() => props.onSelect(null)}
        onDragOver={onDragOver}
        onDrop={onDrop}
        nodesConnectable={!readOnly}
        nodesDraggable={!readOnly}
        deleteKeyCode={null}
        selectionKeyCode="Shift"
        multiSelectionKeyCode={MULTI_SELECT_KEYS}
        snapToGrid
        snapGrid={[GRID, GRID]}
        nodeExtent={[
          [0, 0],
          [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
        ]}
        minZoom={ZOOM.min}
        maxZoom={ZOOM.max}
        fitView
        fitViewOptions={FIT_VIEW}
        connectOnClick={!readOnly}
      >
        <Background variant={BackgroundVariant.Dots} gap={GRID} size={1} color="var(--grid-dot)" />
      </ReactFlow>
      <CanvasMenu
        container={section}
        menu={menu}
        entries={props.entries}
        onClose={() => setMenu(null)}
        onAction={(action, value) => {
          if (menu) props.onMenuAction(action, menu.target, value);
        }}
      />

      <div className="pointer-events-none absolute inset-x-0 bottom-3 flex flex-wrap items-end justify-between gap-2 px-3">
        <div
          role="toolbar"
          aria-label="Canvas tools"
          className="pointer-events-auto flex items-center gap-0.5 rounded-lg border bg-background p-1 shadow-sm"
        >
          <ToolButton
            label="Undo"
            title={`Undo (${modKey}Z)`}
            onClick={props.onUndo}
            disabled={readOnly || !props.canUndo}
          >
            <Undo2 />
          </ToolButton>
          <ToolButton
            label="Redo"
            title={`Redo (${modKey}⇧Z)`}
            onClick={props.onRedo}
            disabled={readOnly || !props.canRedo}
          >
            <Redo2 />
          </ToolButton>
          <div aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
          <ToolButton
            label="Zoom out"
            onClick={() => zoomBy(-ZOOM.step)}
            disabled={zoom <= ZOOM.min}
          >
            <ZoomOut />
          </ToolButton>
          <span aria-live="polite" className="w-11 text-center text-[12px] tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <ToolButton label="Zoom in" onClick={() => zoomBy(ZOOM.step)} disabled={zoom >= ZOOM.max}>
            <ZoomIn />
          </ToolButton>
          <ToolButton
            label="Fit to screen"
            onClick={() => void flow.fitView({ ...FIT_VIEW, duration: 150 })}
          >
            <Maximize />
          </ToolButton>
          <ToolButton label="Auto-arrange" onClick={props.onArrange} disabled={readOnly}>
            <Layers />
          </ToolButton>
        </div>
        {readOnly ? null : (
          <p
            className={cn(
              'pointer-events-none rounded-md bg-background/90 px-2 py-1 text-[12px] text-muted-foreground max-[600px]:hidden',
              armed && 'text-foreground',
            )}
          >
            {armed ? BUILDER_COPY.hintArmed : BUILDER_COPY.hintIdle(modKey)}
          </p>
        )}
      </div>
    </section>
  );
}

function ToolButton({
  label,
  title,
  onClick,
  disabled,
  children,
}: {
  label: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-8 [&_svg]:size-4"
      aria-label={label}
      title={title ?? label}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  );
}
