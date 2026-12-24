'use client';

// What changed between two agent versions (D-261), setting by setting: values before and after,
// the system prompt and "How to respond" as an inline text diff (long unchanged runs collapsed),
// lists as added and removed names, a Jev's rules by position and name. Additions and removals
// are <ins> and <del> with a spoken label, never colour alone.

import type { AgentDiffEntry, JevRuleChange, TextDiffPart } from '@weir/schemas';
import { Badge } from '@weir/ui';
import { ArrowRight, ArrowUpDown, Minus, Pencil, Plus } from 'lucide-react';
import { useState } from 'react';

/** Unchanged runs longer than this many lines show their ends only, until expanded. */
const CONTEXT_LINES = 2;

export function VersionDiff({ entries }: { entries: AgentDiffEntry[] }) {
  return (
    <ul className="grid gap-3" aria-label="Changes">
      {entries.map((entry) => (
        <li key={entry.key} className="grid min-w-0 gap-1.5 border-b pb-3 last:border-b-0">
          <span className="font-medium text-[13px]">{entry.label}</span>
          {entry.kind === 'value' ? (
            <ValueChange before={entry.before} after={entry.after} />
          ) : entry.kind === 'text' ? (
            <TextChange parts={entry.parts} />
          ) : entry.kind === 'list' ? (
            <ListChange added={entry.added} removed={entry.removed} />
          ) : (
            <RulesChange changes={entry.changes} />
          )}
        </li>
      ))}
    </ul>
  );
}

function ValueChange({ before, after }: { before: string | null; after: string | null }) {
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px]">
      <del className="break-all text-muted-foreground">
        <span className="sr-only">Before: </span>
        {before ?? 'Not set'}
      </del>
      <ArrowRight aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />
      <ins className="break-all font-medium no-underline">
        <span className="sr-only">After: </span>
        {after ?? 'Not set'}
      </ins>
    </p>
  );
}

function ListChange({ added, removed }: { added: string[]; removed: string[] }) {
  return (
    <div className="grid gap-1 text-[13px]">
      {added.length > 0 ? (
        <p className="flex min-w-0 items-start gap-1.5">
          <Plus aria-hidden="true" className="mt-0.5 size-3.5 flex-none text-success" />
          <span className="min-w-0 break-words">
            <span className="text-muted-foreground">Added: </span>
            <code className="font-mono text-[12.5px]">{added.join(', ')}</code>
          </span>
        </p>
      ) : null}
      {removed.length > 0 ? (
        <p className="flex min-w-0 items-start gap-1.5">
          <Minus aria-hidden="true" className="mt-0.5 size-3.5 flex-none text-danger" />
          <span className="min-w-0 break-words">
            <span className="text-muted-foreground">Removed: </span>
            <code className="font-mono text-[12.5px]">{removed.join(', ')}</code>
          </span>
        </p>
      ) : null}
    </div>
  );
}

/** An unchanged part shown in full, or its first and last lines around a "show" button. */
function Unchanged({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const lines = text.split('\n');
  if (open || lines.length <= CONTEXT_LINES * 2 + 2) return <span>{text}</span>;
  const head = lines.slice(0, CONTEXT_LINES).join('\n');
  const tail = lines.slice(-CONTEXT_LINES).join('\n');
  const hidden = lines.length - CONTEXT_LINES * 2;
  return (
    <span>
      {head}
      {'\n'}
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="my-1 rounded-sm bg-muted px-1.5 py-0.5 font-sans text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        Show {hidden} unchanged lines
      </button>
      {'\n'}
      {tail}
    </span>
  );
}

function TextChange({ parts }: { parts: TextDiffPart[] }) {
  return (
    <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-[10px] border bg-muted/40 p-3 font-mono text-[12.5px] leading-relaxed">
      {parts.map((part, index) =>
        part.op === 'same' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and never reordered
          <Unchanged key={index} text={part.text} />
        ) : part.op === 'added' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and never reordered
          <ins key={index} className="rounded-[3px] bg-success-bg text-success no-underline">
            <span className="sr-only">[added: </span>
            {part.text}
            <span className="sr-only">]</span>
          </ins>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and never reordered
          <del key={index} className="rounded-[3px] bg-danger-bg text-danger">
            <span className="sr-only">[removed: </span>
            {part.text}
            <span className="sr-only">]</span>
          </del>
        ),
      )}
    </pre>
  );
}

const RULE_CHANGE = {
  added: { word: 'Added', icon: Plus, variant: 'success' },
  removed: { word: 'Removed', icon: Minus, variant: 'danger' },
  changed: { word: 'Changed', icon: Pencil, variant: 'info' },
  moved: { word: 'Moved', icon: ArrowUpDown, variant: 'secondary' },
} as const;

function RulesChange({ changes }: { changes: JevRuleChange[] }) {
  return (
    <ul className="grid gap-2">
      {changes.map((change) => {
        const { word, icon: Icon, variant } = RULE_CHANGE[change.change];
        return (
          <li
            key={`${change.change}:${change.label}`}
            className="grid min-w-0 gap-1 rounded-[10px] border p-2.5 text-[13px]"
          >
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant={variant}>
                <Icon aria-hidden="true" />
                {word}
              </Badge>
              <span className="font-medium">{change.label}</span>
              {change.change === 'moved' ? (
                <span className="text-muted-foreground">
                  from position {change.from} to {change.to}
                </span>
              ) : null}
            </span>
            {change.before && change.after ? (
              <>
                <del className="break-words text-muted-foreground">
                  <span className="sr-only">Before: </span>
                  {change.before}
                </del>
                <ins className="break-words no-underline">
                  <span className="sr-only">After: </span>
                  {change.after}
                </ins>
              </>
            ) : change.before ? (
              <del className="break-words text-muted-foreground">{change.before}</del>
            ) : change.after ? (
              <span className="break-words">{change.after}</span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
