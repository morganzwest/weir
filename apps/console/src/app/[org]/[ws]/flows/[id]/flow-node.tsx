'use client';

// A step on the canvas (T5.2, prototype build-pages §3.3; plain-language cards, D-306): input port
// at the top centre (none on the trigger), a header with the category icon tile, name and type
// label, a slot for the live badge (T5.7), then a sentence saying what the step does with the
// values it uses as chips (plain-sentence.ts), and, when the step has a problem, the first issue
// in words at the bottom. The technical summary is the sentence's tooltip. Output ports come from
// the registry; branch labels (Yes, No…) sit on the connections (flow-edge.tsx). The sentence and
// badges are visual only: the node's accessible name, from its content, is `{Type label}: {name}`.

import { FLOW_LIMITS } from '@weir/schemas';
import { cn } from '@weir/ui';
import { Handle, type Node, type NodeProps, Position } from '@xyflow/react';
import { CircleAlert } from 'lucide-react';
import { memo, useEffect, useRef } from 'react';
import type { SentencePart } from '../../../../../lib/flow-builder/plain-sentence';
import { CATEGORY_TILE, type NodeTypeDefinition } from '../../../../../lib/flow-builder/registry';

interface StepNodeData extends Record<string, unknown> {
  definition: NodeTypeDefinition;
  name: string;
  /** The technical summary (type registry); the sentence's tooltip. */
  summary: string;
  /** What the step does, in words (D-306). */
  sentence: readonly SentencePart[];
  ports: readonly string[];
  /** Validation errors on this step (T5.4 sets it); red border and the issue line. */
  hasError?: boolean;
  /** The first error's message, shown at the bottom of the card. */
  issue?: string;
  /** Live traffic badge (T5.7); hidden when absent. */
  live?: { label: string; tone: 'info' | 'danger' | 'secondary'; title: string };
  readOnly: boolean;
  /** Set while the step is renamed in place (F2, D-157): the new name, or null to cancel. */
  onRenamed?: (name: string | null) => void;
}

export type StepNode = Node<StepNodeData, 'step'>;

const LIVE_TONE = {
  info: 'bg-info-bg text-info',
  danger: 'bg-danger-bg text-danger',
  secondary: 'bg-secondary text-secondary-foreground',
} as const;

const handleClass =
  '!size-2.5 !rounded-full !border-2 !border-muted-foreground !bg-card transition-transform hover:!scale-125 hover:!border-primary';

/** In-place rename (F2): Enter or leaving keeps the name, Escape cancels. */
function RenameInput({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      ref={ref}
      defaultValue={name}
      aria-label="Step name"
      maxLength={FLOW_LIMITS.nodeNameMax}
      className="nodrag nopan w-full rounded-md border border-input bg-background px-1 font-semibold text-[14px] leading-tight outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') finish(event.currentTarget.value);
        else if (event.key === 'Escape') finish(null);
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}

function Sentence({ parts }: { parts: readonly SentencePart[] }) {
  return (
    <>
      {parts.map((part, index) =>
        'text' in part ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and rebuilt together.
          <span key={index}>{part.text}</span>
        ) : (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and rebuilt together.
            key={index}
            className="inline rounded-md bg-muted px-1.5 py-px font-medium text-foreground [box-decoration-break:clone]"
          >
            {part.value}
          </span>
        ),
      )}
    </>
  );
}

function StepNodeView({ data, selected }: NodeProps<StepNode>) {
  const { definition, name, summary, sentence, ports, hasError, issue, live, readOnly, onRenamed } =
    data;
  const Icon = definition.icon;
  const branched = ports.length > 1;
  return (
    <div
      className={cn(
        'relative w-[260px] overflow-visible rounded-[14px] border bg-card text-card-foreground shadow-sm transition-shadow hover:shadow-md',
        selected && 'border-ring shadow-md ring-[3px] ring-ring/30',
        hasError && 'border-danger',
      )}
    >
      {definition.hasInput ? (
        <Handle
          type="target"
          position={Position.Top}
          id="in"
          isConnectable={!readOnly}
          className={handleClass}
        />
      ) : null}
      <div className="flex items-center gap-2.5 px-3 pt-3 pb-1.5">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-8 flex-none place-items-center rounded-[9px]',
            CATEGORY_TILE[definition.category],
          )}
        >
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          {onRenamed ? (
            <RenameInput name={name} onDone={onRenamed} />
          ) : (
            <div className="truncate font-semibold text-[14px] leading-tight">
              <span className="sr-only">{definition.label}: </span>
              {name}
            </div>
          )}
          <div
            aria-hidden="true"
            className="truncate text-[12px] text-muted-foreground leading-snug"
          >
            {definition.label}
          </div>
        </div>
        {live ? (
          <span
            aria-hidden="true"
            title={live.title}
            className={cn(
              'inline-flex flex-none items-center gap-1.5 rounded-full px-2 py-0.5 font-semibold text-[11.5px]',
              LIVE_TONE[live.tone],
            )}
          >
            <span className="size-1.5 rounded-full bg-current" />
            {live.label}
          </span>
        ) : null}
      </div>
      <div
        aria-hidden="true"
        title={summary}
        className={cn(
          'line-clamp-3 px-3 text-[13px] text-muted-foreground leading-[1.6]',
          hasError ? 'pb-2' : 'pb-3',
        )}
      >
        {sentence.length > 0 ? <Sentence parts={sentence} /> : summary || definition.description}
      </div>
      {hasError ? (
        <div
          aria-hidden="true"
          className="flex items-start gap-1.5 rounded-b-[13px] bg-danger-bg px-3 py-1.5 font-medium text-[12px] text-danger leading-snug"
        >
          <CircleAlert className="mt-px size-3.5 flex-none" />
          <span className="line-clamp-2">
            {issue ?? 'Select this step to see what needs fixing.'}
          </span>
        </div>
      ) : null}
      {ports.map((port, index) => {
        const left = branched ? `${((index + 1) * 100) / (ports.length + 1)}%` : '50%';
        return (
          <Handle
            key={port}
            type="source"
            position={Position.Bottom}
            id={port}
            isConnectable={!readOnly}
            style={{ left }}
            className={handleClass}
          />
        );
      })}
    </div>
  );
}

export const FlowStepNode = memo(StepNodeView);
