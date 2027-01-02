'use client';

// The run's step timeline (SPEC FR-78, prototype main-pages.md §6.3, CONVENTIONS §10.2
// StepTimeline): one button per checkpointed step with its status dot, node type, attempts,
// memoised and checkpointed flags and a mini Gantt bar; then "Next: {node}" while the run is about
// to start a step, or how the run ended.

import type { RunDetail, RunStepView } from '@weir/core';
import { isActiveRunStatus, isSimulatedStep, TEST_RUN_COPY } from '@weir/schemas';
import { Badge, cn } from '@weir/ui';
import { Ban, Bot, Clock, Flag, FlaskConical } from 'lucide-react';
import { formatTime } from '../../../../../lib/events/format';
import {
  formatDuration,
  ganttBar,
  NODE_CATEGORY_CLASS,
  NODE_TYPES_UI,
  retryCopy,
  stepDot,
} from '../../../../../lib/runs/format';

const STATUS_WORD: Record<RunStepView['status'], string> = {
  running: 'running',
  retrying: 'retrying',
  waiting: 'waiting',
  completed: 'completed',
  failed: 'failed',
  skipped: 'skipped',
};

/** A decision an agent or condition step returned, shown as code (prototype). */
function decisionOf(output: unknown): string | null {
  if (typeof output !== 'object' || output === null) return null;
  const decision = (output as { decision?: unknown }).decision;
  return typeof decision === 'string' && decision.length <= 80 ? decision : null;
}

function Dot({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        'relative z-[1] grid size-7 flex-none place-items-center rounded-full border',
        className,
      )}
    >
      {children}
    </span>
  );
}

export function StepTimeline({
  run,
  selectedId,
  now,
  timeZone,
  onSelect,
}: {
  run: RunDetail;
  selectedId: string | null;
  now: number;
  timeZone: string;
  onSelect: (stepId: string) => void;
}) {
  const active = isActiveRunStatus(run.status);
  const ended = !active && run.endedAt !== null;
  const followed = run.next !== null || ended;
  return (
    <ol aria-label="Steps" className="relative">
      {run.steps.map((step, index) => {
        const type = NODE_TYPES_UI[step.type];
        const TypeIcon = type.icon;
        const dot = stepDot(step.status);
        const DotIcon = dot.icon;
        const bar = ganttBar(step, run, now);
        const selected = step.id === selectedId;
        const decision = decisionOf(step.output);
        const last = index === run.steps.length - 1 && !followed;
        return (
          <li key={step.id} className="relative pb-3.5">
            {last ? null : (
              <span
                aria-hidden="true"
                className="absolute top-7 bottom-0 left-[13px] w-0.5 bg-border"
              />
            )}
            <button
              type="button"
              aria-pressed={selected}
              data-step-id={step.id}
              onClick={() => onSelect(step.id)}
              className="group grid w-full cursor-pointer grid-cols-[28px_minmax(0,1fr)] gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <Dot className={dot.className}>
                <DotIcon
                  aria-hidden="true"
                  className={cn('size-3.5', dot.spin && 'animate-spin motion-reduce:animate-none')}
                />
              </Dot>
              <span
                className={cn(
                  'block min-w-0 rounded-lg border px-3 py-2.5 transition-colors group-hover:border-ring',
                  selected && 'border-foreground group-hover:border-foreground',
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'grid size-5 flex-none place-items-center rounded-[5px]',
                        NODE_CATEGORY_CLASS[type.category],
                      )}
                    >
                      <TypeIcon className="size-3" />
                    </span>
                    <strong className="truncate font-medium">{step.name}</strong>
                  </span>
                  <span
                    className="whitespace-nowrap text-muted-foreground text-xs"
                    suppressHydrationWarning
                  >
                    {step.endedAt
                      ? formatDuration(Date.parse(step.endedAt) - Date.parse(step.startedAt))
                      : step.status === 'retrying'
                        ? (retryCopy(step.resumeAt, now) ?? STATUS_WORD.retrying)
                        : STATUS_WORD[step.status]}
                  </span>
                </span>
                <span className="mt-2 flex flex-wrap items-center gap-1 text-muted-foreground text-xs">
                  <span>{type.label}</span>
                  {step.attempt > 1 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <Badge variant="warning">{step.attempt} attempts</Badge>
                    </>
                  ) : null}
                  {step.memoised ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <Badge variant="secondary">memoised on resume</Badge>
                    </>
                  ) : null}
                  {step.status === 'completed' ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>checkpointed</span>
                    </>
                  ) : null}
                  {run.test && isSimulatedStep(step) ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <Badge variant="info">
                        <FlaskConical aria-hidden="true" />
                        {TEST_RUN_COPY.simulated}
                      </Badge>
                    </>
                  ) : null}
                  {step.reasoning?.agentName ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <Badge variant="agent">
                        <Bot aria-hidden="true" />
                        {step.reasoning.agentName}
                      </Badge>
                    </>
                  ) : null}
                  {decision ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <code className="font-mono">{decision}</code>
                    </>
                  ) : null}
                  <span className="sr-only">, {STATUS_WORD[step.status]}</span>
                </span>
                <span
                  aria-hidden="true"
                  className="relative mt-2 block h-1.5 overflow-hidden rounded-full bg-muted"
                >
                  <i
                    className="absolute inset-y-0 rounded-full bg-agent opacity-70"
                    style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                  />
                </span>
              </span>
            </button>
          </li>
        );
      })}
      {run.next ? (
        <li className="relative grid grid-cols-[28px_minmax(0,1fr)] gap-3 pb-3.5 opacity-60">
          <Dot className="bg-background text-muted-foreground">
            <Clock aria-hidden="true" className="size-3.5" />
          </Dot>
          <span className="block rounded-lg border px-3 py-2.5 text-[13px]">
            Next: {run.next.name}
          </span>
        </li>
      ) : null}
      {ended && run.endedAt ? (
        <li className="relative grid grid-cols-[28px_minmax(0,1fr)] gap-3">
          <Dot
            className={
              run.status === 'completed'
                ? 'border-transparent bg-success-bg text-success'
                : 'border-transparent bg-danger-bg text-danger'
            }
          >
            {run.status === 'completed' ? (
              <Flag aria-hidden="true" className="size-3.5" />
            ) : (
              <Ban aria-hidden="true" className="size-3.5" />
            )}
          </Dot>
          <span className="block rounded-lg border px-3 py-2.5 text-[13px]">
            {run.status === 'completed' ? 'Run completed' : `Run ${run.status}`} at{' '}
            <time dateTime={run.endedAt}>{formatTime(run.endedAt, timeZone)}</time>
          </span>
        </li>
      ) : null}
    </ol>
  );
}
