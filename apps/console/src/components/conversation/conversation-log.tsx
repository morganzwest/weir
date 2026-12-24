'use client';

// The conversation log (FR-46, D-124, D-317): guest messages, what each agent turn did and its
// reply, as the Playground and the conversation drawer both show it. D-317: a turn's retrieval
// row opens the passages it read (source, section, score and the text the model was given), and
// a reply's line names the model, agent version, tokens and cost.

import type { PlaygroundItem, PlaygroundPassage, PlaygroundTurnDetail } from '@weir/core';
import { retrievalScoreTone } from '@weir/schemas';
import { Badge, cn } from '@weir/ui';
import {
  BookOpen,
  ChevronDown,
  CircleX,
  Database,
  ListChecks,
  PenLine,
  ShieldAlert,
  UserCheck,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useId, useState } from 'react';
import { CONVERSATION_COPY } from '../../lib/conversation/drawer';
import { formatTime } from '../../lib/events/format';
import { formatCost, formatInteger } from '../../lib/runs/format';
import { ProviderSettingsText } from '../provider-settings-text';

const TONE_VARIANT = { success: 'success', warning: 'warning', neutral: 'secondary' } as const;

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p
        data-kind="user"
        className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-[13.5px] text-primary-foreground"
      >
        {text}
      </p>
    </div>
  );
}

const TOOL_ICONS = {
  blocked: { Icon: ShieldAlert, className: 'text-danger' },
  retrieval: { Icon: BookOpen, className: 'text-agent' },
  contract: { Icon: Zap, className: 'text-agent' },
  approval: { Icon: UserCheck, className: 'text-warning' },
  failed: { Icon: CircleX, className: 'text-danger' },
  // D-256: which rule of a Jev decided.
  rule: { Icon: ListChecks, className: 'text-agent' },
} as const;

/** D-317: `claude-sonnet-5-5 · agent v4 · 9,812 in / 162 out · £0.0281`. */
function replyMeta(detail: PlaygroundTurnDetail, fallback: string | null): string | null {
  if (!detail.model) return fallback;
  return [
    detail.model,
    detail.agentVersion === null ? null : `agent v${detail.agentVersion}`,
    `${formatInteger(detail.tokensIn)} in / ${formatInteger(detail.tokensOut)} out`,
    formatCost(detail.costMicroPence),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function LogItem({
  item,
  base,
  timeZone,
  detail,
  defaultOpen = false,
}: {
  item: PlaygroundItem;
  base: string;
  timeZone: string;
  /** D-317: the details of the turn the item belongs to, when known. */
  detail?: PlaygroundTurnDetail | undefined;
  /** Open the passages a turn read at first (the drawer); closed in the Playground. */
  defaultOpen?: boolean;
}) {
  if (item.kind === 'user') return <UserBubble text={item.text} />;
  if (item.kind === 'bot') {
    const meta =
      detail && item.meta !== 'Fallback reply' ? replyMeta(detail, item.meta) : item.meta;
    return (
      <div className="flex flex-col items-start gap-1">
        <p
          data-kind="bot"
          className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-bl-sm border border-agent/30 bg-agent-bg px-3 py-2 text-[13.5px] text-foreground"
        >
          {item.text}
        </p>
        {meta ? (
          <span className="px-1 font-mono text-[11px] text-muted-foreground">
            {detail ? `${detail.agentName} · ` : ''}
            {meta} · <time dateTime={item.ts}>{formatTime(item.ts, timeZone)}</time>
          </span>
        ) : null}
      </div>
    );
  }
  const { Icon, className } = TOOL_ICONS[item.icon];
  const href = item.link
    ? item.link.kind === 'run'
      ? `${base}/runs/${encodeURIComponent(item.link.runId)}`
      : `${base}/approvals`
    : null;
  const reading =
    item.icon === 'retrieval' && detail && (detail.passages.length > 0 || detail.live.length > 0)
      ? detail
      : null;
  return (
    <div
      data-kind="tool"
      data-icon={item.icon}
      className="flex flex-col gap-2 rounded-md border bg-muted/40 px-3 py-2 text-[12.5px]"
    >
      <div className="flex items-start gap-2">
        <Icon aria-hidden="true" className={cn('mt-0.5 size-4 flex-none', className)} />
        <p className="min-w-0 flex-1 break-words">
          <ProviderSettingsText text={item.text} base={base} />
          {href && item.link ? (
            <>
              {' '}
              <Link
                href={href}
                className="font-medium text-agent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {item.link.label}
              </Link>
            </>
          ) : null}
        </p>
        <time dateTime={item.ts} className="flex-none font-mono text-[11px] text-muted-foreground">
          {formatTime(item.ts, timeZone)}
        </time>
      </div>
      {reading ? <WhatItRead detail={reading} defaultOpen={defaultOpen} /> : null}
    </div>
  );
}

/** D-317: the passages and live records a turn read, behind a disclosure. */
function WhatItRead({
  detail,
  defaultOpen,
}: {
  detail: PlaygroundTurnDetail;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();
  const count = detail.passages.length;
  return (
    <div className="pl-6">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md font-medium text-agent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
      >
        <ChevronDown
          aria-hidden="true"
          className={cn('size-3.5 transition-transform motion-reduce:transition-none', {
            '-rotate-90': !open,
          })}
        />
        {open ? CONVERSATION_COPY.hideRead : CONVERSATION_COPY.showRead(count)}
      </button>
      <div id={panelId} hidden={!open} className="mt-2 flex flex-col gap-2">
        {count > 0 ? (
          <>
            <p className="font-medium text-muted-foreground">{CONVERSATION_COPY.read(count)}</p>
            <ol className="flex flex-col gap-2" data-testid="passages">
              {detail.passages.map((p) => (
                <Passage key={p.n} passage={p} />
              ))}
            </ol>
          </>
        ) : null}
        {detail.live.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="font-medium text-muted-foreground">{CONVERSATION_COPY.live}</p>
            <ul className="flex flex-col gap-1">
              {detail.live.map((l) => (
                <li key={l.ref} className="flex items-center gap-2">
                  <Database aria-hidden="true" className="size-3.5 text-agent" />
                  <span>{l.sourceName ?? 'Live source'}</span>
                  <code className="font-mono text-[11px] text-muted-foreground">{l.ref}</code>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {detail.piiMasked > 0 ? (
          <p className="text-muted-foreground">{CONVERSATION_COPY.masked(detail.piiMasked)}</p>
        ) : null}
      </div>
    </div>
  );
}

/** One passage a reply read (D-317); also the Shadow sheet's "Show what it read" (D-320). */
export function Passage({ passage }: { passage: PlaygroundPassage }) {
  const tone = retrievalScoreTone(passage.score);
  return (
    <li className="rounded-md border bg-card px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono text-[11px] text-muted-foreground">[{passage.n}]</span>
        <span className="font-medium">{passage.title}</span>
        {passage.sourceName ? (
          <span className="text-muted-foreground">in {passage.sourceName}</span>
        ) : null}
        <Badge variant={TONE_VARIANT[tone]} className="ml-auto font-mono">
          {passage.score.toFixed(2)}
        </Badge>
      </div>
      {passage.text ? (
        <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground leading-relaxed">
          {passage.text}
        </p>
      ) : null}
      {passage.textFrom === 'source' ? (
        <p className="mt-1 text-[11.5px] text-warning">{CONVERSATION_COPY.textNow}</p>
      ) : passage.textFrom === null ? (
        <p className="mt-1 text-[11.5px] text-muted-foreground">{CONVERSATION_COPY.textGone}</p>
      ) : null}
    </li>
  );
}

/**
 * A reply the agent is writing (D-272): the agent bubble growing as the text arrives. `aria-busy`
 * keeps screen readers from reading every update of the log; they read the finished reply.
 */
export function WritingBubble({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-start gap-1" aria-busy="true">
      <p
        data-kind="bot"
        data-writing="true"
        className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-bl-sm border border-agent/30 bg-agent-bg px-3 py-2 text-[13.5px] text-foreground"
      >
        {text}
        <span
          aria-hidden="true"
          className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[2px] animate-pulse bg-agent motion-reduce:animate-none"
        />
      </p>
      <span className="inline-flex items-center gap-1 px-1 font-mono text-[11px] text-muted-foreground">
        <PenLine aria-hidden="true" className="size-3 text-agent" />
        Writing
      </span>
    </div>
  );
}

export function Typing() {
  return (
    <div className="flex justify-start">
      <span
        role="img"
        aria-label="Agent is thinking"
        className="inline-flex items-center gap-1 rounded-2xl rounded-bl-sm bg-agent-bg px-3 py-3"
      >
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="size-1.5 animate-bounce rounded-full bg-agent motion-reduce:animate-none"
            style={{ animationDelay: `${i * 150}ms` }}
          />
        ))}
      </span>
    </div>
  );
}
