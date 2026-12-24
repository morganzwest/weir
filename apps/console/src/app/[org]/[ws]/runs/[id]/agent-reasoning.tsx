'use client';

// The Agent reasoning tab of an agent step (SPEC FR-44, FR-78, prototype main-pages.md §6.4,
// D-125): the agent (linked, in the agent colour), the model and temperature, the instruction, the
// decision ("Thinking…" while the step runs), the reason, any text, usage and cost, then the
// knowledge chunks it retrieved with their relevance, title and text.

import type { RunStepView } from '@weir/core';
import { RETRIEVAL_COPY, retrievalScoreTone } from '@weir/schemas';
import { Badge } from '@weir/ui';
import { Bot } from 'lucide-react';
import Link from 'next/link';
import { usageProviderLabel } from '../../../../../lib/agents/decision-agents';
import { formatCost, formatInteger, pluralise } from '../../../../../lib/runs/format';

const TONE_VARIANT = { success: 'success', warning: 'warning', neutral: 'secondary' } as const;

/** D-309: Jev's usage is labelled `Jev (TypeSafe)`. */
const providerName = usageProviderLabel;

/** A string field of the step output, or null. */
function field(output: unknown, name: string): string | null {
  if (typeof output !== 'object' || output === null) return null;
  const value = (output as Record<string, unknown>)[name];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 border-b py-2.5 last:border-b-0 sm:grid-cols-[120px_minmax(0,1fr)] sm:gap-3">
      <dt className="text-muted-foreground text-xs sm:pt-0.5">{label}</dt>
      <dd className="min-w-0 break-words text-[13px]">{children}</dd>
    </div>
  );
}

/** What the step says when it has no decision yet. */
function pendingDecision(step: RunStepView): string {
  if (step.status === 'running' || step.status === 'retrying') return 'Thinking…';
  if (step.status === 'failed') return 'No decision: the step failed.';
  return 'No decision recorded.';
}

export function AgentReasoning({ step, base }: { step: RunStepView; base: string }) {
  const reasoning = step.reasoning;
  const agent = step.agent;
  const decision = field(step.output, 'decision');
  const reason = field(step.output, 'reason');
  const text = field(step.output, 'text');
  const agentId = reasoning?.agentId ?? agent?.agentId ?? '';
  const chunks = reasoning?.chunks ?? [];
  return (
    <div className="grid gap-4">
      <dl data-agent-reasoning="">
        <Row label="Agent">
          {agentId ? (
            <Link
              href={`${base}/agents/${encodeURIComponent(agentId)}`}
              className="inline-flex items-center gap-1.5 rounded-sm font-medium text-agent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Bot aria-hidden="true" className="size-3.5" />
              {reasoning?.agentName ?? 'Deleted agent'}
            </Link>
          ) : (
            <span className="text-muted-foreground">No agent chosen</span>
          )}
        </Row>
        <Row label="Model">
          {agent ? (
            <span>
              {providerName(agent.provider)} · <span className="font-mono">{agent.model}</span> ·
              temperature {agent.temperature}
              {agent.fallbackFrom ? (
                <span className="block text-muted-foreground text-xs">
                  Fallback model: {providerName(agent.fallbackFrom.provider)}{' '}
                  {agent.fallbackFrom.model} did not answer.
                </span>
              ) : null}
            </span>
          ) : (
            <span className="text-muted-foreground">Not called yet</span>
          )}
        </Row>
        <Row label="Instruction">
          <span className="whitespace-pre-line">{reasoning?.instruction || '–'}</span>
        </Row>
        <Row label="Decision">
          {decision ? (
            <code className="rounded bg-agent-bg px-1.5 py-0.5 font-mono text-agent text-xs">
              {decision}
            </code>
          ) : (
            <span className="text-muted-foreground">{pendingDecision(step)}</span>
          )}
          {reasoning && reasoning.decisions.length > 0 ? (
            <span className="mt-1 block text-muted-foreground text-xs">
              Allowed: {reasoning.decisions.join(', ')}
            </span>
          ) : null}
        </Row>
        <Row label="Reason">{reason ?? <span className="text-muted-foreground">–</span>}</Row>
        {text ? (
          <Row label="Text">
            <blockquote className="whitespace-pre-line border-agent border-l-2 pl-3 italic">
              {text}
            </blockquote>
          </Row>
        ) : null}
        <Row label="Usage">
          {agent ? (
            <span className="font-mono text-xs tabular-nums">
              {formatInteger(agent.tokensIn)} in · {formatInteger(agent.tokensOut)} out ·{' '}
              {formatCost(agent.costMicroPence)}
              {(agent.calls ?? 1) > 1 ? (
                <span className="font-sans text-muted-foreground">
                  {' '}
                  across {pluralise(agent.calls ?? 1, 'call')}
                </span>
              ) : null}
            </span>
          ) : (
            <span className="text-muted-foreground">–</span>
          )}
        </Row>
      </dl>
      <section aria-labelledby={`knowledge-${step.id}`}>
        <h4 id={`knowledge-${step.id}`} className="mb-2 font-medium text-[13px]">
          Knowledge retrieved
        </h4>
        {chunks.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            {agent ? 'No knowledge was retrieved for this step.' : 'Nothing retrieved yet.'}
          </p>
        ) : (
          <ol className="grid gap-2">
            {chunks.map((chunk) => {
              const score = chunk.score === null ? null : chunk.score.toFixed(2);
              return (
                <li
                  key={chunk.id}
                  data-chunk-id={chunk.id}
                  className="grid gap-1 rounded-md border p-2.5 text-[13px]"
                >
                  <div className="flex items-start gap-2">
                    {score !== null && chunk.score !== null ? (
                      <Badge
                        variant={TONE_VARIANT[retrievalScoreTone(chunk.score)]}
                        className="font-mono tabular-nums"
                        aria-label={RETRIEVAL_COPY.scoreLabel(score)}
                      >
                        {score}
                      </Badge>
                    ) : null}
                    <span className="min-w-0 break-words font-medium">
                      {chunk.title || 'Untitled chunk'}
                    </span>
                  </div>
                  <p className="line-clamp-4 break-words text-muted-foreground">
                    {chunk.text ?? 'This chunk is no longer in the knowledge base.'}
                  </p>
                  {chunk.sourceName ? (
                    <p className="truncate text-muted-foreground text-xs">{chunk.sourceName}</p>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
