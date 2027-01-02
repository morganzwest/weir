'use client';

// The flow builder (T5.1, T5.2, SPEC FR-62, FR-65, prototype build-pages §3, D-143): top bar, step
// palette, canvas and the inspector slot around one `useReducer` store. Saving sends the draft with
// the `draft_revision` it was loaded at; when someone else saved first the server refuses and the
// builder offers to reload (D-30). Keyboard shortcuts follow build-pages §3.3.
//
// T5.5 (FR-63, FR-64, FR-66..69, D-152): live validation (debounced, against the workspace) with
// error borders and the issues dialog; Validate, Test run, the More menu (version history, flow
// settings, pause or resume, duplicate, discard, delete), Publish with its diff and change note,
// and the Canvas or Definition (JSON) view. Publish and test run save a dirty draft first, because
// both act on a stored `draft_revision` (D-16). T5.6 (D-186) adds the Code view: the draft as
// TypeScript with @weirlabs/sdk.
//
// Polish: in-app links ask before leaving unsaved edits (and other navigation saves the draft
// first, D-149); the flow panel edits the description and shows run figures; the live traffic
// overlay (T5.7, build-pages §3.4) badges steps and pulses connections, refreshed on run updates.
//
// D-157: right-click menus on the canvas (flow-canvas.tsx, canvas-menu.tsx) act through
// `onMenuAction` here; the builder clipboard copies, cuts and pastes steps (in memory and on the
// system clipboard), and multi-step selections can be duplicated, deleted, aligned and arranged.

import type { FlowActivity, FlowVersionRow } from '@weir/core';
import type { FlowDetail, FlowDraft, FlowIssue, FlowStatus, TestEffects } from '@weir/schemas';
import {
  FLOW_LIMITS,
  FLOW_STORAGE_COPY,
  FLOW_STORAGE_LIMITS,
  flowDraftSchema,
  runFiltersToSearchParams,
} from '@weir/schemas';
import {
  Badge,
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  Input,
  toast,
} from '@weir/ui';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import {
  Activity,
  ArrowLeft,
  Braces,
  CircleAlert,
  CircleDot,
  Code,
  Copy,
  Ellipsis,
  GitCommitHorizontal,
  History,
  Layers,
  ListChecks,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Save,
  SlidersHorizontal,
  Trash2,
  Undo2,
  Upload,
  Workflow,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { loadFlowAction, saveFlowDraftAction } from '../../../../../actions/flow-draft';
import {
  activeFlowRunsAction,
  duplicateFlowAction,
  flowActivityAction,
  flowVersionAction,
  flowVersionsAction,
  publishFlowAction,
  restoreFlowVersionAction,
  startFlowTestRunAction,
  validateFlowDraftAction,
} from '../../../../../actions/flows';
import { useLiveTopic } from '../../../../../components/live/live-provider';
import { BreadcrumbLabel } from '../../../../../components/shell/breadcrumb-label';
import {
  type BuilderClip,
  clipOf,
  clipText,
  parseClip,
} from '../../../../../lib/flow-builder/clipboard';
import { flowCode } from '../../../../../lib/flow-builder/code-view';
import type { MenuAction, MenuTarget } from '../../../../../lib/flow-builder/context-menu';
import type { InspectorCatalog } from '../../../../../lib/flow-builder/inspector-catalog';
import {
  cfgFromForm,
  formFromCfg,
  triggerForKind,
} from '../../../../../lib/flow-builder/inspector-forms';
import {
  definitionView,
  type FlowDiff,
  flowDiff,
  PUBLISH_COPY,
  samplePayload,
} from '../../../../../lib/flow-builder/publish';
import {
  type BuilderContext,
  nodeTypes,
  type PaletteEntry,
} from '../../../../../lib/flow-builder/registry';
import { builderCommandFor, isTypingTarget } from '../../../../../lib/flow-builder/shortcuts';
import { singleFlight } from '../../../../../lib/flow-builder/single-flight';
import {
  type AlignTo,
  type BuilderDoc,
  type BuilderState,
  builderReducer,
  canRedo,
  canUndo,
  connectProblem,
  type InsertWhere,
  initBuilderState,
  isDirty,
  LAYOUT,
  nextNodeId,
  nodeOf,
  redoLabel,
  type Selection,
  selectedNodeIds,
  undoLabel,
} from '../../../../../lib/flow-builder/state';
import {
  hotEdgeIds,
  type TrafficBadge,
  trafficBadge,
} from '../../../../../lib/flow-builder/traffic';
import {
  referencesBrokenByDelete,
  valueSchemaContext,
} from '../../../../../lib/flow-builder/value-picker';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { DeleteFlowDialog, PauseFlowDialog } from '../_components/flow-dialogs';
import { BUILDER_COPY } from './builder-copy';
import {
  IssuesDialog,
  PublishDialog,
  SettingsDialog,
  TestRunDialog,
  VersionsSheet,
} from './builder-dialogs';
import { ContractSchemaDialog, StepValuesDialog } from './canvas-menu';
import { DefinitionView, FlowCodeView } from './code-views';
import { FIT_VIEW, FlowCanvas } from './flow-canvas';
import { InspectorPanel } from './inspector-panel';
import { InspectorResizeHandle, useInspectorWidth } from './inspector-resize';
import { StepPalette } from './step-palette';

export interface FlowBuilderProps {
  params: { org: string; ws: string };
  base: string;
  flow: FlowDetail;
  agents: readonly { id: string; name: string }[];
  /** What the inspector forms pick from (T5.3). */
  catalog: InspectorCatalog;
  /** Run figures for the flow panel and the live traffic overlay (build-pages §3.4, §3.5). */
  activity: FlowActivity;
  canWrite: boolean;
  /** `flows:publish` (T5.5). */
  canPublish: boolean;
  /** The organisation's time zone, for version history times. */
  timeZone: string;
  isMac: boolean;
}

/** Live validation waits this long after the last edit (D-152). */
const VALIDATE_DEBOUNCE_MS = 400;
const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const STATUS: Record<
  FlowStatus,
  { label: string; variant: 'success' | 'secondary' | 'outline'; icon: typeof CircleDot }
> = {
  active: { label: 'Active', variant: 'success', icon: CircleDot },
  paused: { label: 'Paused', variant: 'secondary', icon: Pause },
  draft: { label: 'Draft', variant: 'outline', icon: Pencil },
};

const docOf = (flow: FlowDetail): BuilderDoc => ({
  name: flow.name,
  description: flow.description,
  draft: flow.draft,
});

/** Live traffic refreshes at most this often while runs update. */
const ACTIVITY_REFRESH_MS = 1_000;

/**
 * The in-app link a click would follow, or null (modified clicks, new tabs, downloads, other
 * origins and same-page links are left alone).
 */
function guardedHref(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = (event.target as Element | null)?.closest?.('a[href]');
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) return null;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  if (url.pathname === window.location.pathname && url.search === window.location.search) {
    return null;
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

// An open menu (the More menu, a canvas context menu) also keeps the shortcuts off.
const dialogOpen = () =>
  document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null;

/** Focuses the first field of the inspector (or the one labelled `label`) once it renders. */
function focusInspector(label?: string) {
  window.requestAnimationFrame(() => {
    const inspector = document.querySelector('aside[aria-label="Inspector"]');
    if (!inspector) return;
    const byLabel = label
      ? Array.from(inspector.querySelectorAll('label')).find((l) => l.textContent === label)
      : undefined;
    const target = byLabel?.htmlFor
      ? document.getElementById(byLabel.htmlFor)
      : inspector.querySelector<HTMLElement>('input:not([type="hidden"]), [role="combobox"]');
    target?.focus();
  });
}

const focusStep = (id: string) =>
  window.requestAnimationFrame(() =>
    document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)?.focus(),
  );

export function FlowBuilder(props: FlowBuilderProps) {
  return (
    <ReactFlowProvider>
      <Builder {...props} />
    </ReactFlowProvider>
  );
}

function Builder({
  params,
  base,
  flow,
  agents,
  catalog,
  activity: initialActivity,
  canWrite,
  canPublish,
  timeZone,
  isMac,
}: FlowBuilderProps) {
  const readOnly = !canWrite;
  const modKey = isMac ? '⌘' : 'Ctrl+';
  const rf = useReactFlow();
  const router = useRouter();
  const [state, dispatch] = useReducer(builderReducer, flow, (f) =>
    initBuilderState(docOf(f), f.draftRevision),
  );
  const [meta, setMeta] = useState({
    status: flow.status,
    currentVersion: flow.currentVersion,
    hasUnpublishedChanges: flow.hasUnpublishedChanges,
  });
  const [saving, setSaving] = useState(false);
  // One save at a time; later calls share the pending one (publish and test wait for it).
  const saveOnce = useMemo(() => singleFlight((run: () => Promise<number | null>) => run()), []);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const inspectorWidth = useInspectorWidth();
  const revealRef = useRef<string | null>(null);
  const [view, setView] = useState<'canvas' | 'code' | 'definition'>('canvas');
  const [issues, setIssues] = useState<FlowIssue[]>([]);
  const [issuesOpen, setIssuesOpen] = useState<null | 'validate' | 'publish'>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishInfo, setPublishInfo] = useState<{
    diff: FlowDiff | null;
    inFlight: number;
    warnings: string[];
  }>({ diff: null, inFlight: 0, warnings: [] });
  const [testOpen, setTestOpen] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<FlowVersionRow[] | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [pauseOpen, setPauseOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const validationSeq = useRef(0);
  // Builder clipboard (D-157): the last copied steps and how often they were pasted.
  const [clip, setClip] = useState<BuilderClip | null>(null);
  const pasteCount = useRef(0);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [valuesFor, setValuesFor] = useState<string | null>(null);
  const [schemaOpen, setSchemaOpen] = useState(false);
  const [activity, setActivity] = useState(initialActivity);
  const [showTraffic, setShowTraffic] = useState(true);
  // Where an intercepted in-app link was going while the draft had unsaved changes.
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const leaving = useRef(false);

  const dirty = isDirty(state);
  const { draft } = state.doc;
  const flowName = state.doc.name;
  const context = useMemo<BuilderContext>(
    () => ({ draft, agents, catalog: { ...catalog, flowName } }),
    [draft, agents, catalog, flowName],
  );
  const entries = useMemo(() => nodeTypes.palette(context), [context]);

  // Live validation (FR-64) against the workspace, debounced; only the latest answer counts.
  const validate = useCallback(
    async (target: FlowDraft): Promise<FlowIssue[] | null> => {
      validationSeq.current += 1;
      const seq = validationSeq.current;
      // D-248: the flow's ID, so a step that runs this very flow is refused.
      const result = await validateFlowDraftAction(params, target, flow.id);
      if (!result.ok) return null;
      if (seq === validationSeq.current) setIssues(result.value);
      return result.value;
    },
    [params, flow.id],
  );
  useEffect(() => {
    if (readOnly) return;
    const timer = window.setTimeout(() => void validate(draft), VALIDATE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draft, readOnly, validate]);
  const errors = useMemo(() => issues.filter((i) => i.severity === 'error'), [issues]);
  const errorNodeIds = useMemo(
    // D-306: each step's first error, shown in words on its card.
    () => {
      const first = new Map<string, string>();
      for (const issue of errors) {
        if (issue.nodeId && !first.has(issue.nodeId)) first.set(issue.nodeId, issue.message);
      }
      return first;
    },
    [errors],
  );
  const unpublished = dirty || meta.hasUnpublishedChanges || meta.status === 'draft';
  // The warning badge: local edits, or a saved draft that differs from the live version. A flow
  // never published is simply a draft, which its status badge already says.
  const showUnpublished =
    dirty ||
    (meta.currentVersion !== null && meta.currentVersion > 0 && meta.hasUnpublishedChanges);

  // Bring a step added from the palette into view once it exists.
  useEffect(() => {
    const id = revealRef.current;
    if (!id) return;
    revealRef.current = null;
    const node = nodeOf(draft, id);
    if (node) void rf.setCenter(node.x + 110, node.y + 36, { zoom: rf.getZoom(), duration: 200 });
  }, [draft, rf]);

  // Leaving with unsaved changes asks first (D-149): the browser's own prompt for reloads and
  // closing the tab, and "Leave without saving?" for in-app links (sidebar, breadcrumbs, Back to
  // flows, inspector links). Next.js client navigation never fires `beforeunload`.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    const onClick = (event: MouseEvent) => {
      if (leaving.current) return;
      const href = guardedHref(event);
      if (!href) return;
      event.preventDefault();
      event.stopPropagation();
      setLeaveTo(href);
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty]);
  const leave = () => {
    const to = leaveTo;
    leaving.current = true;
    setLeaveTo(null);
    if (to) router.push(to);
  };

  // Navigation the click guard cannot see (the command palette, a toast's "Open run") saves the
  // unsaved draft on the way out instead of losing it, unless the member chose to leave.
  const unsavedRef = useRef<{ dirty: boolean; doc: BuilderDoc; saved: BuilderState['saved'] }>({
    dirty,
    doc: state.doc,
    saved: state.saved,
  });
  unsavedRef.current = { dirty, doc: state.doc, saved: state.saved };
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once, on leaving the builder.
  useEffect(
    () => () => {
      const { dirty: unsaved, doc, saved } = unsavedRef.current;
      if (!unsaved || leaving.current || readOnly) return;
      const name = doc.name.trim();
      const description = doc.description ?? '';
      if (name.length < FLOW_STORAGE_LIMITS.nameMin) return;
      void saveFlowDraftAction(params, {
        flowId: flow.id,
        expectedRevision: saved.revision,
        draft: doc.draft,
        ...(name === saved.doc.name ? {} : { name }),
        ...(description === (saved.doc.description ?? '') ? {} : { description }),
      }).then((result) => {
        if (result.ok) toast.success(BUILDER_COPY.autoSaved(name));
      });
    },
    [],
  );

  // Live traffic and the flow panel's run figures follow run updates, one refetch a second.
  const activityTimer = useRef<number | null>(null);
  const refreshActivity = () => {
    if (activityTimer.current !== null) return;
    activityTimer.current = window.setTimeout(() => {
      activityTimer.current = null;
      void flowActivityAction(params, flow.id).then((result) => {
        if (result.ok) setActivity(result.value);
      });
    }, ACTIVITY_REFRESH_MS);
  };
  useEffect(
    () => () => {
      if (activityTimer.current !== null) window.clearTimeout(activityTimer.current);
    },
    [],
  );
  useLiveTopic('runs', undefined, { invalidate: false, onSignal: () => refreshActivity() });
  const liveBadges = useMemo(() => {
    const badges = new Map<string, TrafficBadge>();
    if (!showTraffic) return badges;
    for (const [nodeId, traffic] of Object.entries(activity.traffic)) {
      const badge = trafficBadge(traffic);
      if (badge) badges.set(nodeId, badge);
    }
    return badges;
  }, [activity, showTraffic]);
  const hotEdges = useMemo(
    () => (showTraffic ? hotEdgeIds(draft, activity.hotEdges) : new Set<string>()),
    [activity, showTraffic, draft],
  );

  const addEntry = (entry: PaletteEntry, position?: { x: number; y: number }) => {
    if (readOnly) return;
    if (!position) revealRef.current = nextNodeId(draft);
    dispatch({
      type: 'addNode',
      nodeType: entry.type,
      context: { agents },
      ...(entry.cfg ? { cfg: structuredClone(entry.cfg) } : {}),
      ...(entry.name ? { name: entry.name } : {}),
      ...(position ? { position } : {}),
    });
    setPaletteOpen(false);
  };

  const undo = () => {
    if (!canUndo(state)) toast.info(BUILDER_COPY.nothingToUndo);
    else dispatch({ type: 'undo' });
  };
  const redo = () => {
    if (!canRedo(state)) toast.info(BUILDER_COPY.nothingToRedo);
    else dispatch({ type: 'redo' });
  };
  const undoAction = { label: 'Undo', onClick: () => dispatch({ type: 'undo' }) };

  const deleteNode = (id: string) => {
    const node = nodeOf(draft, id);
    if (!node) return;
    if (!nodeTypes.resolve(node.type).hasInput) {
      toast.error(BUILDER_COPY.triggerDelete, { description: BUILDER_COPY.triggerDeleteBody });
      return;
    }
    // D-153: say when other steps read this step's output, with a way back and to the damage.
    const broken = referencesBrokenByDelete(draft, id, valueSchemaContext(draft, catalog));
    dispatch({ type: 'deleteNode', id });
    // Keep keyboard focus on the canvas: the step before the deleted one, else the first step
    // left (WCAG 2.4.3), instead of dropping it to the page.
    const before =
      draft.edges.find((edge) => edge.to === id)?.from ??
      draft.nodes.find((other) => other.id !== id)?.id;
    if (before) focusStep(before);
    if (broken.count === 0) {
      toast(BUILDER_COPY.deleted(node.name), { action: undoAction });
      return;
    }
    const names = broken.nodeIds.map((nodeId) => nodeOf(draft, nodeId)?.name ?? nodeId);
    const first = broken.nodeIds[0] as string;
    toast(BUILDER_COPY.stepDeleted(node.name), {
      description: BUILDER_COPY.stepDeletedBody(broken.count, names),
      duration: 10_000,
      action: undoAction,
      cancel: { label: BUILDER_COPY.showAffected, onClick: () => goTo(first) },
    });
  };
  const deleteEdge = (id: string) => {
    dispatch({ type: 'deleteEdge', id });
    toast(BUILDER_COPY.connectionRemoved, { action: undoAction });
  };
  const deleteMany = (ids: readonly string[]) => {
    const removable = ids.filter((id) => {
      const node = nodeOf(draft, id);
      return node && nodeTypes.resolve(node.type).hasInput;
    });
    if (removable.length === 1) deleteNode(removable[0] as string);
    if (removable.length < 2) return;
    dispatch({ type: 'deleteNodes', ids: removable });
    toast(BUILDER_COPY.deletedMany(removable.length), { action: undoAction });
  };
  const deleteSelection = () => {
    if (state.selection?.kind === 'node') deleteNode(state.selection.id);
    else if (state.selection?.kind === 'edge') deleteEdge(state.selection.id);
    else if (state.selection?.kind === 'nodes') deleteMany(state.selection.ids);
  };

  /** Copies steps to the builder clipboard; returns the system clipboard text, or null. */
  const copySteps = (ids: readonly string[], cut = false): string | null => {
    const copied = clipOf(draft, ids);
    if (!copied) return null;
    setClip(copied);
    pasteCount.current = 0;
    if (cut) {
      // One toast for the cut (not the delete's own as well), with one Undo.
      const removable = copied.nodes
        .filter((n) => nodeTypes.resolve(n.type).hasInput)
        .map((n) => n.id);
      if (removable.length === 1) dispatch({ type: 'deleteNode', id: removable[0] as string });
      else if (removable.length > 1) dispatch({ type: 'deleteNodes', ids: removable });
      toast(BUILDER_COPY.cut(removable.length), { action: undoAction });
    } else {
      toast(BUILDER_COPY.copied(copied.nodes.length));
    }
    return clipText(copied);
  };
  /** Copy or cut from a menu: also writes the system clipboard. */
  const copyToSystem = (ids: readonly string[], cut = false) => {
    const text = copySteps(ids, cut);
    if (text) void navigator.clipboard?.writeText(text).catch(() => undefined);
  };
  /** Pastes at a canvas point, or offset from the copied steps each time. */
  const paste = (from: BuilderClip | null, at?: { x: number; y: number }) => {
    if (readOnly || !from) return;
    if (draft.nodes.length + from.nodes.length > FLOW_LIMITS.maxNodes) {
      toast.error(BUILDER_COPY.pasteFull, {
        description: BUILDER_COPY.pasteFullBody(FLOW_LIMITS.maxNodes),
      });
      return;
    }
    pasteCount.current += 1;
    dispatch({
      type: 'paste',
      clip: from,
      ...(at ? { at } : { offset: 40 * pasteCount.current }),
    });
    toast(BUILDER_COPY.pasted(from.nodes.length), { action: undoAction });
  };
  const duplicateMany = (ids: readonly string[]) => {
    const copied = clipOf(draft, ids);
    if (copied) dispatch({ type: 'paste', clip: copied, label: 'duplicate steps' });
  };
  const insertEntry = (key: string | undefined, where: InsertWhere) => {
    const entry = entries.find((e) => e.key === key);
    if (readOnly || !entry) return;
    dispatch({
      type: 'insertNode',
      nodeType: entry.type,
      context: { agents },
      where,
      ...(entry.cfg ? { cfg: structuredClone(entry.cfg) } : {}),
      ...(entry.name ? { name: entry.name } : {}),
    });
  };
  /** Later steps whose values read this step's output (D-153 references, condition sources). */
  const usedBy = (id: string): string[] => {
    const broken = referencesBrokenByDelete(draft, id, valueSchemaContext(draft, catalog));
    const conditions = draft.nodes
      .filter((n) => n.type === 'condition' && n.cfg.stepNodeId === id)
      .map((n) => n.id);
    return [...new Set([...broken.nodeIds, ...conditions])];
  };
  const onRenamed = (id: string, name: string | null) => {
    setRenamingId(null);
    const next = name?.trim();
    if (next && next !== nodeOf(draft, id)?.name) {
      dispatch({ type: 'updateNode', id, patch: { name: next }, at: Date.now() });
    }
    focusStep(id);
  };
  const changeTriggerKind = (id: string, kind: string | undefined) => {
    const node = nodeOf(draft, id);
    if (!node || !kind) return;
    const { values, nodeName } = triggerForKind(kind, formFromCfg('trigger', node.cfg), {
      contracts: catalog.contracts,
      flowName,
    });
    const cfg = cfgFromForm('trigger', values, node.cfg);
    dispatch({ type: 'updateNode', id, patch: { cfg, name: nodeName }, at: Date.now() });
    dispatch({ type: 'select', selection: { kind: 'node', id } });
    focusInspector('Starts when');
  };
  const copySample = () => {
    const text = JSON.stringify(samplePayload(draft.trigger, contractFields), null, 2);
    void (navigator.clipboard?.writeText(text) ?? Promise.reject())
      .then(() => toast.success(BUILDER_COPY.sampleCopied))
      .catch(() => toast.error(BUILDER_COPY.copyFailed));
  };

  const onMenuAction = (action: MenuAction, target: MenuTarget, value?: string) => {
    const ids =
      target.kind === 'nodes'
        ? target.ids
        : target.kind === 'node' || target.kind === 'port'
          ? [target.id]
          : [];
    const one = ids[0] ?? '';
    const edge = target.kind === 'edge' ? draft.edges.find((e) => e.id === target.id) : undefined;
    switch (action) {
      case 'addHere': {
        const entry = entries.find((e) => e.key === value);
        if (entry && target.kind === 'pane') {
          addEntry(entry, {
            x: target.point.x - LAYOUT.nodeWidth / 2,
            y: target.point.y - LAYOUT.nodeHeight / 2,
          });
        }
        return;
      }
      case 'paste':
        return paste(clip, target.kind === 'pane' ? target.point : undefined);
      case 'selectAll':
        return dispatch({ type: 'selectAll' });
      case 'arrange':
        return arrange();
      case 'fit':
        return void rf.fitView({ ...FIT_VIEW, duration: 200 });
      case 'zoomReset':
        return void rf.zoomTo(1, { duration: 150 });
      case 'validate':
        return void runValidate();
      case 'testRun':
        return setTestOpen(true);
      case 'undo':
        return undo();
      case 'redo':
        return redo();
      case 'openSettings':
        dispatch({ type: 'select', selection: { kind: 'node', id: one } });
        return focusInspector();
      case 'rename':
        return setRenamingId(one);
      case 'duplicate':
        return ids.length > 1 ? duplicateMany(ids) : duplicate(one);
      case 'copy':
        return copyToSystem(ids);
      case 'cut':
        return copyToSystem(ids, true);
      case 'insertAfter':
        return insertEntry(value, { kind: 'after', id: one });
      case 'insertBefore':
        return insertEntry(value, { kind: 'before', id: one });
      case 'addOnPort':
        if (target.kind === 'port')
          insertEntry(value, { kind: 'after', id: one, port: target.port });
        return;
      case 'connectTo': {
        const [port = '', to = ''] = (value ?? '').split(':');
        return connect(one, port, to);
      }
      case 'values':
        return setValuesFor(one);
      case 'usedBy': {
        const using = usedBy(one);
        dispatch({
          type: 'select',
          selection:
            using.length > 1
              ? { kind: 'nodes', ids: using }
              : using[0]
                ? { kind: 'node', id: using[0] }
                : null,
        });
        return void toast(BUILDER_COPY.usedBySelected(using.length));
      }
      case 'recentRuns': {
        const query = runFiltersToSearchParams({
          q: '',
          status: 'all',
          flowId: flow.id,
          test: false,
        });
        return router.push(`${base}/runs?${query}`);
      }
      case 'delete':
        return ids.length > 1 ? deleteMany(ids) : deleteNode(one);
      case 'changeTriggerKind':
        return changeTriggerKind(one, value);
      case 'viewSchema':
        return setSchemaOpen(true);
      case 'copySample':
        return copySample();
      case 'insertOnEdge':
        if (edge) insertEntry(value, { kind: 'edge', id: edge.id });
        return;
      case 'changeBranch':
        if (edge && value) dispatch({ type: 'changeBranch', id: edge.id, port: value });
        return;
      case 'selectEnds':
        if (edge)
          dispatch({ type: 'select', selection: { kind: 'nodes', ids: [edge.from, edge.to] } });
        return;
      case 'deleteEdge':
        if (edge) deleteEdge(edge.id);
        return;
      case 'align':
        if (value) {
          dispatch({ type: 'align', ids, to: value as AlignTo });
        }
        return;
      case 'arrangeSelection':
        return dispatch({ type: 'arrangeSelection', ids });
      case 'disconnect': {
        const used =
          target.kind === 'port'
            ? draft.edges.find((e) => e.from === target.id && e.port === target.port)
            : undefined;
        if (used) deleteEdge(used.id);
        return;
      }
    }
  };
  const duplicate = (id: string) => {
    const node = nodeOf(draft, id);
    if (node && nodeTypes.resolve(node.type).hasInput) dispatch({ type: 'duplicateNode', id });
  };
  const arrange = () => {
    dispatch({ type: 'arrange' });
    toast(BUILDER_COPY.arranged, { description: BUILDER_COPY.arrangedBody(modKey) });
    window.requestAnimationFrame(() => void rf.fitView({ ...FIT_VIEW, duration: 200 }));
  };
  const connect = (from: string, port: string, to: string) => {
    const problem = connectProblem(draft, from, port, to);
    if (problem) toast.error(problem);
    else dispatch({ type: 'connect', from, port, to });
  };

  /**
   * Saves a dirty draft; returns the stored revision, or null when it could not save. A call while
   * a save is in flight waits for that save and returns its result.
   */
  const save = (quiet = false): Promise<number | null> =>
    readOnly ? Promise.resolve(null) : saveOnce(() => saveNow(quiet));
  const saveNow = async (quiet: boolean): Promise<number | null> => {
    if (!dirty) {
      if (!quiet) {
        toast.success(BUILDER_COPY.saved, {
          description: meta.hasUnpublishedChanges
            ? BUILDER_COPY.savedBody
            : BUILDER_COPY.savedClean,
        });
      }
      return state.saved.revision;
    }
    const doc = state.doc;
    const name = doc.name.trim();
    if (name.length < FLOW_STORAGE_LIMITS.nameMin) {
      toast.error(FLOW_STORAGE_COPY.nameShort);
      return null;
    }
    setSaving(true);
    const result = await saveFlowDraftAction(params, {
      flowId: flow.id,
      expectedRevision: state.saved.revision,
      draft: doc.draft,
      ...(name === state.saved.doc.name ? {} : { name }),
      ...((doc.description ?? '') === (state.saved.doc.description ?? '')
        ? {}
        : { description: doc.description ?? '' }),
    });
    setSaving(false);
    if (result.ok) {
      dispatch({ type: 'saved', doc, revision: result.value.draftRevision });
      setMeta((m) => ({ ...m, hasUnpublishedChanges: result.value.hasUnpublishedChanges }));
      if (!quiet) {
        toast.success(BUILDER_COPY.saved, {
          description: result.value.hasUnpublishedChanges
            ? BUILDER_COPY.savedBody
            : BUILDER_COPY.savedClean,
        });
      }
      return result.value.draftRevision;
    }
    if (result.code === 'conflict') setConflict(true);
    else toast.error(result.error);
    return null;
  };

  const applyFlow = (next: FlowDetail) => {
    dispatch({ type: 'reset', doc: docOf(next), revision: next.draftRevision });
    setMeta({
      status: next.status,
      currentVersion: next.currentVersion,
      hasUnpublishedChanges: next.hasUnpublishedChanges,
    });
  };

  const goTo = (nodeId: string) => {
    const node = nodeOf(draft, nodeId);
    if (!node) return;
    setView('canvas');
    dispatch({ type: 'select', selection: { kind: 'node', id: nodeId } });
    window.requestAnimationFrame(
      () => void rf.setCenter(node.x + 110, node.y + 36, { zoom: rf.getZoom(), duration: 200 }),
    );
  };

  const runValidate = async () => {
    const found = await validate(draft);
    if (found === null) toast.error(SOMETHING_WENT_WRONG);
    else if (found.length === 0)
      toast.success(PUBLISH_COPY.noIssues, { description: PUBLISH_COPY.noIssuesBody });
    else setIssuesOpen('validate');
  };

  const openPublish = async () => {
    const found = await validate(draft);
    if (found === null) {
      toast.error(SOMETHING_WENT_WRONG);
      return;
    }
    if (found.some((i) => i.severity === 'error')) {
      setIssuesOpen('publish');
      return;
    }
    const warnings = found.map((i) => i.message);
    setPublishInfo({ diff: null, inFlight: 0, warnings });
    setPublishOpen(true);
    const live = meta.currentVersion;
    const [definition, inFlight] = await Promise.all([
      live ? flowVersionAction(params, flow.id, live) : null,
      live ? activeFlowRunsAction(params, flow.id) : null,
    ]);
    setPublishInfo({
      diff: flowDiff(
        definition?.ok ? definition.value : null,
        draft,
        state.doc.name !== state.saved.doc.name ||
          (state.doc.description ?? '') !== (state.saved.doc.description ?? ''),
      ),
      inFlight: inFlight?.ok ? inFlight.value : 0,
      warnings,
    });
  };

  const publish = async (note: string): Promise<string | null> => {
    const revision = await save(true);
    if (revision === null) {
      setPublishOpen(false);
      return null;
    }
    const result = await publishFlowAction(params, flow.id, { expectedRevision: revision, note });
    if (!result.ok) {
      if (result.code === 'conflict' && result.error === FLOW_STORAGE_COPY.draftConflict) {
        setPublishOpen(false);
        setConflict(true);
        return null;
      }
      return result.error;
    }
    applyFlow(result.value.flow);
    setPublishOpen(false);
    toast.success(PUBLISH_COPY.published(result.value.version.version), {
      description: PUBLISH_COPY.publishedBody,
    });
    return null;
  };

  const startTest = async (data: Record<string, unknown>, effects: TestEffects) => {
    const revision = await save(true);
    if (revision === null) {
      setTestOpen(false);
      return null;
    }
    const result = await startFlowTestRunAction(params, flow.id, {
      expectedRevision: revision,
      data,
      effects,
    });
    if (!result.ok) return { error: result.error };
    if (!result.value.accepted || !result.value.runId) return { blocked: result.value.checks };
    const runId = result.value.runId;
    setTestOpen(false);
    toast.success(PUBLISH_COPY.testStarted, {
      description: PUBLISH_COPY.testStartedBody(runId),
      action: {
        label: 'Open run',
        onClick: () => router.push(`${base}/runs/${encodeURIComponent(runId)}`),
      },
    });
    return null;
  };

  const openVersions = async () => {
    setVersions(null);
    setVersionsOpen(true);
    const result = await flowVersionsAction(params, flow.id);
    if (result.ok) setVersions(result.value);
    else {
      setVersionsOpen(false);
      toast.error(result.error);
    }
  };

  const restore = async (version: number) => {
    const result = await flowVersionAction(params, flow.id, version);
    const parsed = result.ok ? flowDraftSchema.safeParse(result.value) : null;
    if (!parsed?.success) {
      toast.error(result.ok ? SOMETHING_WENT_WRONG : result.error);
      return;
    }
    dispatch({ type: 'replaceDraft', draft: parsed.data });
    setVersionsOpen(false);
    setView('canvas');
    toast.success(PUBLISH_COPY.restored(version), {
      description: PUBLISH_COPY.restoredBody,
      action: undoAction,
    });
  };

  const discard = async () => {
    if (meta.currentVersion === null) {
      dispatch({ type: 'reset', doc: state.saved.doc, revision: state.saved.revision });
      setDiscardOpen(false);
      toast.success(PUBLISH_COPY.discarded);
      return;
    }
    setDiscarding(true);
    const result = await restoreFlowVersionAction(params, flow.id, {
      expectedRevision: state.saved.revision,
      version: meta.currentVersion,
    });
    setDiscarding(false);
    setDiscardOpen(false);
    if (result.ok) {
      applyFlow(result.value);
      toast.success(PUBLISH_COPY.discarded);
    } else if (result.code === 'conflict') setConflict(true);
    else toast.error(result.error);
  };

  const duplicateFlow = async () => {
    const result = await duplicateFlowAction(params, flow.id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Flow duplicated', { description: 'Opened as a draft.' });
    router.push(`${base}/flows/${encodeURIComponent(result.value.id)}`);
  };

  const savedName = state.saved.doc.name;
  const pauseRef = useMemo(
    () => (pauseOpen ? { id: flow.id, name: savedName } : null),
    [pauseOpen, flow.id, savedName],
  );
  const deleteRef = useMemo(
    () => (deleteOpen ? { id: flow.id, name: savedName } : null),
    [deleteOpen, flow.id, savedName],
  );

  const contractFields = catalog.contracts.find(
    (c) => c.id === draft.trigger.contractId || c.name === draft.trigger.name,
  )?.fields;

  const reload = async () => {
    setReloading(true);
    const result = await loadFlowAction(params, flow.id);
    setReloading(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    applyFlow(result.value);
    setConflict(false);
    toast.success(BUILDER_COPY.reloaded);
  };

  // Shortcuts read the latest handlers through a ref, so the listener is added once.
  const commands = {
    save: () => void save(),
    undo,
    redo,
    duplicate: () => {
      if (state.selection?.kind === 'node') duplicate(state.selection.id);
      else if (state.selection?.kind === 'nodes') duplicateMany(state.selection.ids);
    },
    delete: deleteSelection,
    escape: () => dispatch({ type: 'select', selection: null }),
    selectAll: () => dispatch({ type: 'selectAll' }),
    rename: () => {
      const node = state.selection?.kind === 'node' ? nodeOf(draft, state.selection.id) : null;
      if (node && nodeTypes.resolve(node.type).hasInput) setRenamingId(node.id);
    },
    fit: () => void rf.fitView({ ...FIT_VIEW, duration: 200 }),
    zoomReset: () => void rf.zoomTo(1, { duration: 150 }),
    copy: (cut: boolean) => copySteps(selectedNodeIds(state.selection), cut),
    paste: (text: string) => paste(parseClip(text) ?? clip),
  };
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const command = builderCommandFor(event, {
        typing: isTypingTarget(event.target),
        dialogOpen: dialogOpen(),
      });
      const viewOnly = ['escape', 'selectAll', 'fit', 'zoomReset'];
      if (!command || (readOnly && !viewOnly.includes(command))) return;
      event.preventDefault();
      commandsRef.current[command]();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [readOnly]);

  // Copy, cut and paste of steps through the browser's clipboard events (D-157): only when
  // no text field has focus, no dialog is open and no text is selected on the page.
  useEffect(() => {
    const blocked = (event: ClipboardEvent) =>
      isTypingTarget(event.target) ||
      dialogOpen() ||
      (window.getSelection()?.isCollapsed ?? true) === false;
    const onCopy = (event: ClipboardEvent) => {
      if (blocked(event) || (readOnly && event.type === 'cut')) return;
      const text = commandsRef.current.copy(event.type === 'cut');
      if (!text) return;
      event.clipboardData?.setData('text/plain', text);
      event.preventDefault();
    };
    const onPaste = (event: ClipboardEvent) => {
      if (blocked(event) || readOnly) return;
      event.preventDefault();
      commandsRef.current.paste(event.clipboardData?.getData('text/plain') ?? '');
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCopy);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('cut', onCopy);
      document.removeEventListener('paste', onPaste);
    };
  }, [readOnly]);

  const select = useCallback((selection: Selection) => dispatch({ type: 'select', selection }), []);
  const status = STATUS[meta.status];
  const StatusIcon = status.icon;

  return (
    <div className="-mx-6 -mt-6 -mb-12 flex h-[calc(100dvh-var(--shell-chrome))] flex-col max-[900px]:-mx-4 max-[900px]:-mt-4 max-[900px]:-mb-10">
      {/* One row above 600 px (labels become icons as it narrows); two rows on phones. */}
      <div className="flex flex-wrap items-center gap-1.5 border-b bg-background px-3 py-2 min-[601px]:flex-nowrap min-[601px]:gap-2">
        <Button asChild variant="ghost" size="icon" className="size-8 flex-none">
          <Link href={`${base}/flows`} aria-label="Back to flows">
            <ArrowLeft aria-hidden="true" />
          </Link>
        </Button>
        <h1 className="sr-only">{state.doc.name}</h1>
        {/* The topbar crumb follows a rename as it is typed (prototype shell §2.3). */}
        <BreadcrumbLabel label={state.doc.name.trim() || flow.name} />
        <Input
          value={state.doc.name}
          aria-label="Flow name"
          readOnly={readOnly}
          maxLength={FLOW_STORAGE_LIMITS.nameMax}
          onChange={(event) =>
            dispatch({ type: 'rename', name: event.target.value, at: Date.now() })
          }
          // Transparent in both themes until hover or focus, so it reads as the title.
          className="h-8 w-[min(280px,40vw)] min-w-[100px] shrink border-transparent bg-transparent px-2 font-semibold text-[14px] shadow-none hover:border-input focus-visible:border-input max-[600px]:flex-1 dark:bg-transparent dark:hover:bg-input/30 dark:focus-visible:bg-input/30"
        />
        <Badge variant={status.variant} className="flex-none gap-1">
          <StatusIcon aria-hidden="true" className="size-3" />
          {status.label}
        </Badge>
        {meta.currentVersion ? (
          <Badge
            variant="outline"
            className="flex-none gap-1"
            title={`v${meta.currentVersion} live`}
          >
            <GitCommitHorizontal aria-hidden="true" className="size-3" />
            <span className="max-[600px]:sr-only">v{meta.currentVersion} live</span>
          </Badge>
        ) : null}
        {showUnpublished ? (
          <Badge variant="warning" className="flex-none gap-1" title="Unpublished changes">
            <Pencil aria-hidden="true" className="size-3" />
            <span className="max-[1279px]:sr-only">Unpublished changes</span>
          </Badge>
        ) : null}
        {!readOnly && errors.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 flex-none gap-1 rounded-md bg-danger-bg px-2 text-danger text-xs hover:bg-danger-bg/80 hover:text-danger"
            onClick={() => setIssuesOpen('validate')}
          >
            <CircleAlert aria-hidden="true" className="size-3" />
            {errors.length}
            <span className="max-[600px]:sr-only"> {errors.length === 1 ? 'issue' : 'issues'}</span>
          </Button>
        ) : null}
        <div aria-hidden="true" className="hidden basis-full max-[600px]:block" />
        <div className="flex-1" />
        {/* biome-ignore lint/a11y/useSemanticElements: a toggle button group, not a fieldset. */}
        <div role="group" aria-label="View" className="flex flex-none rounded-md border p-0.5">
          {(
            [
              { value: 'canvas', label: 'Canvas', icon: Workflow },
              { value: 'code', label: 'Code', icon: Code },
              { value: 'definition', label: 'Definition', icon: Braces },
            ] as const
          ).map((option) => (
            <Button
              key={option.value}
              size="sm"
              variant={view === option.value ? 'secondary' : 'ghost'}
              className="h-7 px-2"
              aria-pressed={view === option.value}
              onClick={() => setView(option.value)}
            >
              <option.icon aria-hidden="true" />
              <span className="max-[1279px]:sr-only">{option.label}</span>
            </Button>
          ))}
        </div>
        {readOnly ? null : (
          <>
            <Button
              variant="outline"
              size="icon"
              className="size-8 flex-none min-[901px]:hidden"
              aria-label={paletteOpen ? 'Hide step palette' : 'Show step palette'}
              aria-expanded={paletteOpen}
              aria-controls="flow-step-palette"
              onClick={() => setPaletteOpen((open) => !open)}
            >
              {paletteOpen ? <X aria-hidden="true" /> : <Plus aria-hidden="true" />}
            </Button>
            <Button
              size="sm"
              variant={dirty ? 'default' : 'outline'}
              className="flex-none max-[600px]:hidden"
              onClick={() => void save()}
              disabled={saving}
              title={`Save draft (${modKey}S)`}
            >
              {saving ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Save aria-hidden="true" />
              )}
              <span className="max-[1499px]:sr-only">Save draft</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="flex-none max-[600px]:hidden"
              title="Validate"
              onClick={() => void runValidate()}
            >
              <ListChecks aria-hidden="true" />
              <span className="max-[1499px]:sr-only">Validate</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="flex-none"
              title="Test run"
              onClick={() => setTestOpen(true)}
            >
              <Play aria-hidden="true" />
              <span className="max-[1499px]:sr-only">Test run</span>
            </Button>
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="outline"
              className="size-8 flex-none"
              aria-label="More flow actions"
            >
              <Ellipsis aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {readOnly ? null : (
              <>
                <DropdownMenuItem onSelect={() => void save()} disabled={saving}>
                  <Save aria-hidden="true" />
                  Save draft
                  <DropdownMenuShortcut>{modKey}S</DropdownMenuShortcut>
                </DropdownMenuItem>
                {/* The top bar's Validate button is hidden on phones. */}
                <DropdownMenuItem
                  className="min-[601px]:hidden"
                  onSelect={() => void runValidate()}
                >
                  <ListChecks aria-hidden="true" />
                  Validate
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem onSelect={() => void openVersions()}>
              <History aria-hidden="true" />
              Version history
            </DropdownMenuItem>
            {readOnly ? null : (
              <>
                <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                  <SlidersHorizontal aria-hidden="true" />
                  Flow settings
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={arrange} disabled={view !== 'canvas'}>
                  <Layers aria-hidden="true" />
                  Auto-arrange steps
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem onSelect={() => setShowTraffic((on) => !on)}>
              <Activity aria-hidden="true" />
              {showTraffic ? BUILDER_COPY.hideTraffic : BUILDER_COPY.showTraffic}
            </DropdownMenuItem>
            {readOnly ? null : (
              <>
                <DropdownMenuSeparator />
                {meta.status === 'draft' ? null : (
                  <DropdownMenuItem onSelect={() => setPauseOpen(true)}>
                    {meta.status === 'active' ? (
                      <Pause aria-hidden="true" />
                    ) : (
                      <Play aria-hidden="true" />
                    )}
                    {meta.status === 'active' ? 'Pause flow' : 'Resume flow'}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => void duplicateFlow()}>
                  <Copy aria-hidden="true" />
                  Duplicate flow
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => setDiscardOpen(true)}
                  disabled={!dirty && !(meta.hasUnpublishedChanges && meta.currentVersion)}
                >
                  <Undo2 aria-hidden="true" />
                  Discard unpublished changes
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => setDeleteOpen(true)}>
                  <Trash2 aria-hidden="true" />
                  Delete flow
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {canPublish ? (
          <Button
            size="sm"
            className="flex-none"
            onClick={() => void openPublish()}
            disabled={!unpublished || saving}
          >
            <Upload aria-hidden="true" />
            Publish
          </Button>
        ) : null}
      </div>

      <div className="relative flex min-h-0 flex-1">
        {readOnly || view !== 'canvas' ? null : (
          <aside
            id="flow-step-palette"
            aria-label="Step palette"
            className={cn(
              'w-[272px] flex-none border-r bg-background',
              'max-[900px]:absolute max-[900px]:inset-y-0 max-[900px]:left-0 max-[900px]:z-10 max-[900px]:w-[min(300px,85vw)] max-[900px]:shadow-lg',
              !paletteOpen && 'max-[900px]:hidden',
            )}
          >
            <StepPalette entries={entries} onAdd={(entry) => addEntry(entry)} />
          </aside>
        )}
        {view === 'code' ? (
          <FlowCodeView
            flowName={state.doc.name}
            code={flowCode({
              flowId: flow.id,
              name: state.doc.name,
              description: flow.description,
              currentVersion: meta.currentVersion,
              unpublished,
              draft,
              agents,
              flows: catalog.flows,
              issues,
            })}
          />
        ) : view === 'definition' ? (
          <DefinitionView
            value={definitionView({
              id: flow.id,
              name: state.doc.name,
              status: meta.status,
              currentVersion: meta.currentVersion,
              unpublished,
              draft,
            })}
          />
        ) : (
          <FlowCanvas
            context={context}
            errorNodeIds={errorNodeIds}
            selection={state.selection}
            readOnly={readOnly}
            modKey={modKey}
            canUndo={canUndo(state)}
            canRedo={canRedo(state)}
            liveBadges={liveBadges}
            hotEdges={hotEdges}
            onSelect={select}
            onMove={(id, x, y) => dispatch({ type: 'moveNode', id, x, y, at: Date.now() })}
            onConnect={connect}
            onDropEntry={(key, position) => {
              const entry = entries.find((e) => e.key === key);
              if (entry) addEntry(entry, position);
            }}
            onUndo={undo}
            onRedo={redo}
            onArrange={arrange}
            entries={entries}
            menuContext={() => ({
              canPaste: clip !== null,
              undo: undoLabel(state),
              redo: redoLabel(state),
              usedBy: (id) => usedBy(id).length,
            })}
            onMenuAction={onMenuAction}
            renamingId={renamingId}
            onRenamed={onRenamed}
          />
        )}
        {/* Below 1100 px the inspector is a drawer over the canvas while something is selected (D-150);
            above it, its left edge resizes it (300 px to 45% of the window, kept per browser). */}
        {view === 'canvas' ? (
          <aside
            id="flow-inspector"
            aria-label="Inspector"
            style={{ '--inspector-width': `${inspectorWidth.width}px` } as React.CSSProperties}
            className={cn(
              'relative flex w-[var(--inspector-width)] flex-none flex-col border-l bg-background',
              'max-[1100px]:absolute max-[1100px]:inset-y-0 max-[1100px]:right-0 max-[1100px]:z-10 max-[1100px]:w-[min(340px,92vw)] max-[1100px]:shadow-lg',
              state.selection === null && 'max-[1100px]:hidden',
            )}
          >
            <InspectorResizeHandle {...inspectorWidth} className="max-[1100px]:hidden" />
            <InspectorPanel
              selection={state.selection}
              context={context}
              name={state.doc.name}
              description={state.doc.description ?? ''}
              issues={issues}
              activity={activity}
              readOnly={readOnly}
              modKey={modKey}
              onDescription={(description) =>
                dispatch({ type: 'describe', description, at: Date.now() })
              }
              onEditSettings={() => setSettingsOpen(true)}
              onDuplicate={duplicate}
              onDelete={deleteNode}
              onDeleteEdge={deleteEdge}
              onClose={() => select(null)}
              onUpdate={(id, patch, coalesceKey) =>
                dispatch({
                  type: 'updateNode',
                  id,
                  patch,
                  at: Date.now(),
                  ...(coalesceKey ? { coalesceKey } : {}),
                })
              }
            />
          </aside>
        ) : null}
      </div>

      <IssuesDialog
        open={issuesOpen !== null}
        onOpenChange={(open) => !open && setIssuesOpen(null)}
        issues={issues}
        publishing={issuesOpen === 'publish'}
        nameOf={(id) => nodeOf(draft, id)?.name}
        onGoTo={goTo}
      />
      {canPublish && !readOnly ? (
        <PublishDialog
          open={publishOpen}
          onOpenChange={setPublishOpen}
          next={(meta.currentVersion ?? 0) + 1}
          description={
            meta.currentVersion
              ? PUBLISH_COPY.publishNext(
                  meta.currentVersion + 1,
                  meta.currentVersion,
                  publishInfo.inFlight,
                )
              : PUBLISH_COPY.publishFirst
          }
          diff={publishInfo.diff}
          warnings={publishInfo.warnings}
          onPublish={publish}
        />
      ) : null}
      {readOnly ? null : (
        <>
          <TestRunDialog
            open={testOpen}
            onOpenChange={setTestOpen}
            what={unpublished || !meta.currentVersion ? 'draft' : `v${meta.currentVersion}`}
            errorCount={errors.length}
            initialPayload={JSON.stringify(samplePayload(draft.trigger, contractFields), null, 2)}
            onStart={startTest}
          />
          <SettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            settings={draft.settings}
            onSave={(settings) => dispatch({ type: 'replaceDraft', draft: { ...draft, settings } })}
          />
          <ConfirmDialog
            open={discardOpen}
            onOpenChange={setDiscardOpen}
            busy={discarding}
            title={PUBLISH_COPY.discardTitle}
            description={PUBLISH_COPY.discardBody(meta.currentVersion)}
            confirm="Discard changes"
            destructive
            onConfirm={() => void discard()}
          />
          <PauseFlowDialog
            params={params}
            flow={pauseRef}
            pause={meta.status === 'active'}
            onOpenChange={setPauseOpen}
            onDone={(status) => setMeta((m) => ({ ...m, status }))}
          />
          <DeleteFlowDialog
            params={params}
            flow={deleteRef}
            onOpenChange={setDeleteOpen}
            onDeleted={() => {
              leaving.current = true;
              router.push(`${base}/flows`);
            }}
          />
        </>
      )}
      <StepValuesDialog
        node={valuesFor ? (nodeOf(draft, valuesFor) ?? null) : null}
        onOpenChange={(open) => !open && setValuesFor(null)}
      />
      <ContractSchemaDialog
        open={schemaOpen}
        onOpenChange={setSchemaOpen}
        contract={catalog.contracts.find((c) => c.id === draft.trigger.contractId) ?? null}
      />
      <VersionsSheet
        open={versionsOpen}
        onOpenChange={setVersionsOpen}
        flowName={state.doc.name}
        versions={versions}
        timeZone={timeZone}
        canRestore={!readOnly}
        onRestore={(v) => void restore(v)}
      />

      <Dialog open={leaveTo !== null} onOpenChange={(open) => !open && setLeaveTo(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{BUILDER_COPY.leaveTitle}</DialogTitle>
            <DialogDescription>{BUILDER_COPY.leaveBody(state.doc.name)}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLeaveTo(null)}>
              {BUILDER_COPY.leaveKeep}
            </Button>
            <Button variant="destructive" onClick={leave}>
              {BUILDER_COPY.leaveConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={conflict} onOpenChange={(open) => !reloading && setConflict(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{BUILDER_COPY.conflictTitle}</DialogTitle>
            <DialogDescription>{BUILDER_COPY.conflictBody}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConflict(false)} disabled={reloading}>
              {BUILDER_COPY.conflictKeep}
            </Button>
            <Button onClick={() => void reload()} disabled={reloading}>
              {reloading ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {BUILDER_COPY.conflictReload}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
