'use client';

// The selected step (SPEC FR-78, prototype main-pages.md §6.4): type and ID, name, status, when it
// started, how long it took and the attempt, then the tabs: Agent reasoning (agent steps only, and
// their default, T3.9, D-125), Input, Output (the default otherwise) and Logs.

import type { RunStepView } from '@weir/core';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  cn,
  JsonView,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@weir/ui';
import { CircleX } from 'lucide-react';
import { ProviderSettingsText } from '../../../../../components/provider-settings-text';
import { formatTime } from '../../../../../lib/events/format';
import { formatDuration, NODE_TYPES_UI, retryCopy } from '../../../../../lib/runs/format';
import { AgentReasoning } from './agent-reasoning';

export type StepTab = 'reasoning' | 'input' | 'output' | 'logs';

const TABS: readonly { value: StepTab; label: string }[] = [
  { value: 'reasoning', label: 'Agent reasoning' },
  { value: 'input', label: 'Input' },
  { value: 'output', label: 'Output' },
  { value: 'logs', label: 'Logs' },
];

/** The tab shown for `step`: the chosen one if the step has it, else the step type's default. */
export function stepTabFor(step: RunStepView | null, chosen: StepTab | null): StepTab {
  const isAgent = step?.type === 'agent';
  if (chosen && (chosen !== 'reasoning' || isAgent)) return chosen;
  return isAgent ? 'reasoning' : 'output';
}

export function StepDetail({
  step,
  runQueued,
  tab,
  onTabChange,
  timeZone,
  base,
  now,
}: {
  step: RunStepView | null;
  runQueued: boolean;
  /** The page's clock, for "Retrying in {n}s". */
  now: number;
  tab: StepTab;
  onTabChange: (tab: StepTab) => void;
  timeZone: string;
  /** Workspace URL prefix, for the agent link. */
  base: string;
}) {
  if (!step) {
    return (
      <p className="text-[13px] text-muted-foreground">
        {runQueued
          ? 'Queued. The run starts when its flow has a free slot.'
          : 'The first step is starting…'}
      </p>
    );
  }
  const type = NODE_TYPES_UI[step.type];
  return (
    <section aria-labelledby="step-detail-title">
      <div className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-muted-foreground text-xs">
            {type.label} · <span className="font-mono">{step.id}</span>
          </div>
          <h3 id="step-detail-title" className="truncate font-semibold text-base">
            {step.name}
          </h3>
        </div>
        <StatusBadge status={step.status} />
      </div>
      <div className="mb-4 flex flex-wrap gap-3 text-muted-foreground text-xs">
        <span>
          Started <time dateTime={step.startedAt}>{formatTime(step.startedAt, timeZone)}</time>
        </span>
        <span suppressHydrationWarning>
          {step.endedAt
            ? `Took ${formatDuration(Date.parse(step.endedAt) - Date.parse(step.startedAt))}`
            : step.status === 'retrying'
              ? (retryCopy(step.resumeAt, now) ?? 'Retrying')
              : 'In progress'}
        </span>
        <span>Attempt {step.attempt}</span>
      </div>
      <Tabs value={tab} onValueChange={(value) => onTabChange(value as StepTab)}>
        <TabsList variant="underline" aria-label="Step details">
          {TABS.filter((t) => t.value !== 'reasoning' || step.type === 'agent').map((t) => (
            <TabsTrigger key={t.value} value={t.value}>
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {step.type === 'agent' ? (
          <TabsContent value="reasoning" className="mt-4">
            <AgentReasoning step={step} base={base} />
          </TabsContent>
        ) : null}
        <TabsContent value="input" className="mt-4">
          {step.input === null ? (
            <p className="text-[13px] text-muted-foreground">No input recorded.</p>
          ) : (
            <JsonView value={step.input} label="Step input" />
          )}
        </TabsContent>
        <TabsContent value="output" className="mt-4 flex flex-col gap-4">
          {step.status === 'failed' ? (
            <Alert variant="danger">
              <CircleX aria-hidden="true" />
              <AlertTitle>Step failed</AlertTitle>
              <AlertDescription className="break-words">
                {step.error ? (
                  <ProviderSettingsText text={step.error} base={base} />
                ) : (
                  'The step failed without an error message. See Logs.'
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          {step.output !== null ? (
            <JsonView value={step.output} label="Step output" />
          ) : (
            <p className="text-[13px] text-muted-foreground">
              {step.status === 'waiting'
                ? 'Waiting. Output is recorded when the step resumes.'
                : step.status === 'failed'
                  ? 'No output: the step did not complete.'
                  : 'No output yet.'}
            </p>
          )}
        </TabsContent>
        <TabsContent value="logs" className="mt-4">
          {step.logs.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No log lines yet.</p>
          ) : (
            <ol aria-label="Step logs" className="font-mono text-xs leading-[1.9]">
              {step.logs.map((log, index) => (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: log lines are append-only
                  key={index}
                  className={cn('break-words', log.level === 'error' && 'text-danger')}
                >
                  <time dateTime={log.ts} className="text-muted-foreground">
                    {formatTime(log.ts, timeZone)}
                  </time>{' '}
                  {log.level === 'error' ? <span className="sr-only">Error: </span> : null}
                  {log.msg}
                </li>
              ))}
            </ol>
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}
