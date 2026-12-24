'use client';

// Inspector column (T5.2 frame, T5.3 forms; prototype build-pages §3.5): the flow panel when
// nothing is selected (description, trigger and settings, Edit settings, run stats and recent
// runs), the connection panel, and for a step a header (category tile, editable step name, type
// and copyable ID), a scrolling body with the step's validation issues and the registry entry's
// `inspector` form (step-forms.tsx), and a footer with Duplicate and Delete step.

import type { FlowActivity } from '@weir/core';
import { FLOW_LIMITS, FLOW_STORAGE_LIMITS, type FlowIssue } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  cn,
  Input,
  Label,
  StatusBadge,
  Textarea,
} from '@weir/ui';
import { Check, CircleX, Copy, SlidersHorizontal, Trash2, TriangleAlert, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { formatAgo } from '../../../../../lib/approvals/inbox';
import {
  type BuilderContext,
  type BuilderNode,
  CATEGORY_TILE,
  nodeTypes,
} from '../../../../../lib/flow-builder/registry';
import type { Selection } from '../../../../../lib/flow-builder/state';
import { TRIGGER_ICONS } from '../../../../../lib/flow-builder/trigger-icons';
import { useNow } from '../../../../../lib/runs/use-now';
import { BUILDER_COPY } from './builder-copy';
import { registerBuiltinInspectors } from './inspector/step-forms';
import { MissingValuesAlert } from './inspector/template-field';
import { ValuePickerScopeProvider } from './inspector/value-scope';

registerBuiltinInspectors();

export function InspectorPanel({
  selection,
  context,
  name,
  description,
  issues,
  activity,
  readOnly,
  modKey,
  onDescription,
  onEditSettings,
  onDuplicate,
  onDelete,
  onDeleteEdge,
  onClose,
  onUpdate,
}: {
  selection: Selection;
  context: BuilderContext;
  name: string;
  description: string;
  /** Live validation issues of the draft (T5.5); a step lists its own. */
  issues: readonly FlowIssue[];
  activity: FlowActivity;
  readOnly: boolean;
  modKey: string;
  onDescription: (description: string) => void;
  onEditSettings: () => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onDeleteEdge: (id: string) => void;
  /** Clears the selection (prototype `Close inspector`). */
  onClose: () => void;
  onUpdate: (
    id: string,
    patch: { name?: string; cfg?: Record<string, unknown> },
    coalesceKey?: string,
  ) => void;
}) {
  const { draft } = context;
  const nameOf = (id: string) => draft.nodes.find((n) => n.id === id)?.name ?? id;

  if (selection?.kind === 'edge') {
    const edge = draft.edges.find((e) => e.id === selection.id);
    if (edge) {
      return (
        <div className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="font-medium text-[11.5px] text-muted-foreground uppercase tracking-wide">
              Connection
            </p>
            <CloseButton onClose={onClose} />
          </div>
          <h2 className="font-semibold text-[15px]">
            {nameOf(edge.from)} → {nameOf(edge.to)}
          </h2>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-[13px]">
            <dt className="text-muted-foreground">From port</dt>
            <dd>
              <code className="font-mono text-[12px]">{edge.port}</code>
            </dd>
          </dl>
          <p className="text-[13px] text-muted-foreground">
            Follows this path when “{nameOf(edge.from)}” finishes
            {edge.port === 'out' ? '' : ' with '}
            {edge.port === 'out' ? null : (
              <code className="font-mono text-[12px]">{edge.port}</code>
            )}
            .
          </p>
          {readOnly ? null : (
            <Button
              variant="outline"
              size="sm"
              className="text-danger hover:text-danger"
              onClick={() => onDeleteEdge(edge.id)}
            >
              <Trash2 aria-hidden="true" />
              Remove connection
            </Button>
          )}
        </div>
      );
    }
  }

  const node: BuilderNode | undefined =
    selection?.kind === 'node' ? draft.nodes.find((n) => n.id === selection.id) : undefined;

  if (!node) {
    return (
      <div className="@container min-h-0 flex-1 overflow-y-auto">
        <FlowPanel
          name={name}
          description={description}
          context={context}
          activity={activity}
          readOnly={readOnly}
          modKey={modKey}
          onDescription={onDescription}
          onEditSettings={onEditSettings}
        />
      </div>
    );
  }
  const own = issues.filter((issue) => issue.nodeId === node.id);

  const definition = nodeTypes.resolve(node.type);
  const Icon = definition.icon;
  const Form = definition.inspector;
  const isTrigger = !definition.hasInput;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-none border-b px-4 py-3">
        <h2 className="sr-only">{node.name}</h2>
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              'grid size-7 flex-none place-items-center rounded-md',
              CATEGORY_TILE[definition.category],
            )}
          >
            <Icon className="size-4" />
          </span>
          <Input
            aria-label="Step name"
            value={node.name}
            readOnly={readOnly}
            maxLength={FLOW_LIMITS.nodeNameMax}
            className="h-8 min-w-0 flex-1 border-transparent bg-transparent px-1.5 font-semibold text-[15px] shadow-none hover:border-input focus-visible:border-input dark:bg-transparent"
            onChange={(event) => onUpdate(node.id, { name: event.target.value }, 'name')}
          />
          <CloseButton onClose={onClose} />
        </div>
        {/* The ID always shows in full: it is what run logs and validation messages name. */}
        <div className="mt-0.5 flex min-w-0 items-center gap-1 pl-[2.625rem] text-[12px] text-muted-foreground">
          <span className="truncate">{definition.label}</span>
          <span aria-hidden="true">·</span>
          <span className="flex-none font-mono">{node.id}</span>
          <CopyIdButton id={node.id} />
        </div>
      </div>
      <div className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3.5">
        {own.length > 0 ? (
          <ul className="grid gap-2" aria-label="Issues with this step">
            {own.map((issue, i) => {
              const error = issue.severity === 'error';
              const Icon = error ? CircleX : TriangleAlert;
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: issues are positional and recomputed together.
                <li key={i}>
                  <Alert variant={error ? 'danger' : 'warning'}>
                    <Icon aria-hidden="true" />
                    <AlertTitle className="sr-only">{error ? 'Error' : 'Warning'}</AlertTitle>
                    <AlertDescription className="text-foreground">{issue.message}</AlertDescription>
                  </Alert>
                </li>
              );
            })}
          </ul>
        ) : null}
        {Form ? (
          <ValuePickerScopeProvider node={node} context={context} readOnly={readOnly}>
            <MissingValuesAlert />
            <Form
              key={node.id}
              node={node}
              context={context}
              readOnly={readOnly}
              onChange={(patch, coalesceKey) => onUpdate(node.id, patch, coalesceKey)}
            />
          </ValuePickerScopeProvider>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            {definition.summary(node, context) || definition.description}
          </p>
        )}
      </div>
      {readOnly || isTrigger ? null : (
        <div className="flex flex-none items-center justify-between gap-2 border-t bg-background px-4 py-2">
          <Button
            variant="outline"
            size="sm"
            title={`Duplicate (${modKey}D)`}
            onClick={() => onDuplicate(node.id)}
          >
            <Copy aria-hidden="true" />
            Duplicate
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-danger hover:text-danger"
            onClick={() => onDelete(node.id)}
          >
            <Trash2 aria-hidden="true" />
            Delete step
          </Button>
        </div>
      )}
    </div>
  );
}

/** How long the copy button shows its check after copying. */
const COPIED_MS = 1500;

/** Copies the step ID; shows a check and announces "Copied" for a moment. */
function CopyIdButton({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="size-6 flex-none text-muted-foreground [&_svg]:size-3.5"
        aria-label="Copy step ID"
        title="Copy step ID"
        onClick={() => void copy()}
      >
        {copied ? (
          <Check aria-hidden="true" className="text-success" />
        ) : (
          <Copy aria-hidden="true" />
        )}
      </Button>
      <span className="sr-only" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
    </>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-7 flex-none"
      aria-label="Close inspector"
      onClick={onClose}
    >
      <X aria-hidden="true" />
    </Button>
  );
}

/** Nothing selected: the flow itself (build-pages §3.5). */
function FlowPanel({
  name,
  description,
  context,
  activity,
  readOnly,
  modKey,
  onDescription,
  onEditSettings,
}: {
  name: string;
  description: string;
  context: BuilderContext;
  activity: FlowActivity;
  readOnly: boolean;
  modKey: string;
  onDescription: (description: string) => void;
  onEditSettings: () => void;
}) {
  const id = useId();
  const { trigger, settings } = context.draft;
  const base = context.catalog?.base ?? '';
  const TriggerIcon = TRIGGER_ICONS[trigger.kind];
  const { stats, recent } = activity;
  const now = useNow(true, 30_000);
  const facts: { label: string; value: React.ReactNode }[] = [
    {
      label: 'Trigger',
      value: (
        <span className="flex min-w-0 items-center gap-1.5">
          <TriggerIcon aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />
          <code className="truncate font-mono text-[12px]" title={trigger.name}>
            {trigger.kind === 'schedule' ? (trigger.cron ?? trigger.name) : trigger.name || '–'}
          </code>
        </span>
      ),
    },
    { label: 'Retries', value: BUILDER_COPY.retries(settings.retries) },
    { label: 'Timeout', value: BUILDER_COPY.timeout(settings.timeoutMinutes) },
    { label: 'Concurrency', value: BUILDER_COPY.concurrency(settings.concurrency) },
    {
      label: 'Idempotency',
      value: settings.idempotency ? (
        <code className="break-all font-mono text-[12px]">{settings.idempotency}</code>
      ) : (
        <span className="text-muted-foreground">{BUILDER_COPY.noIdempotency}</span>
      ),
    },
    {
      label: 'Hand off on failure',
      value: settings.handoffOnFailure ? 'On' : 'Off',
    },
  ];
  return (
    <div className="flex min-h-full flex-col gap-4 p-4">
      <div className="grid gap-1">
        <p className="font-medium text-[11.5px] text-muted-foreground uppercase tracking-wide">
          Flow
        </p>
        <h2 className="break-words font-semibold text-[15px]">{name}</h2>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-description`}>{BUILDER_COPY.descriptionLabel}</Label>
        <Textarea
          id={`${id}-description`}
          rows={3}
          maxLength={FLOW_STORAGE_LIMITS.descriptionMax}
          readOnly={readOnly}
          value={description}
          onChange={(event) => onDescription(event.target.value)}
        />
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-[13px]">
        {facts.map((fact) => (
          <div key={fact.label} className="contents">
            <dt className="text-muted-foreground">{fact.label}</dt>
            <dd className="min-w-0">{fact.value}</dd>
          </div>
        ))}
      </dl>
      {readOnly ? null : (
        <Button variant="outline" size="sm" className="self-start" onClick={onEditSettings}>
          <SlidersHorizontal aria-hidden="true" />
          {BUILDER_COPY.editSettings}
        </Button>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Stat label={BUILDER_COPY.runs24h} value={stats.runs24h.toLocaleString('en-GB')} />
        <Stat
          label={BUILDER_COPY.success}
          value={stats.successRate === null ? '–' : `${(stats.successRate * 100).toFixed(1)}%`}
        />
      </div>
      <section
        aria-labelledby={`${id}-recent`}
        className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5"
      >
        <h3 id={`${id}-recent`} className="font-medium text-[13px]">
          {BUILDER_COPY.recentRuns}
        </h3>
        {recent.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">{BUILDER_COPY.noRuns}</p>
        ) : (
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-1">
            {recent.map((run) => (
              <li key={run.id}>
                <Link
                  href={`${base}/runs/${encodeURIComponent(run.id)}`}
                  className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-[12.5px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <StatusBadge status={run.status} />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{run.id}</span>
                  <span className="flex-none text-muted-foreground">
                    {formatAgo(run.createdAt, now)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="mt-auto text-[12.5px] text-muted-foreground">
        {BUILDER_COPY.inspectorFooter(modKey)}
      </p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-2.5">
      <p className="text-[12px] text-muted-foreground">{label}</p>
      <p className="font-semibold text-[18px] tabular-nums">{value}</p>
    </div>
  );
}
