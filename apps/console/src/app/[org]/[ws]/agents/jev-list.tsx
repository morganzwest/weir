'use client';

// The Decision agents tab of the Agents page (D-256, D-307): a card per decision agent (the whole
// card links to it) with its engine (Jev), status, purpose, what it listens to and may call, how
// many rules it has and its turns today; the empty state; and "New decision agent". A decision
// agent spends nothing, so there is no spend bar. D-262: each card's menu duplicates it for people
// who may write.

import type { JevListRow } from '@weir/core';
import { DECISION_ENGINE_LABELS, JEV_COPY } from '@weir/schemas';
import { Badge, Button, EmptyState, StatusBadge } from '@weir/ui';
import { ListChecks, Plus, ScrollText, Zap } from 'lucide-react';
import Link from 'next/link';
import { plural } from '../../../../lib/events/format';
import { CardMenu } from './_components/card-menu';

export function JevList({
  rows,
  base,
  canWrite,
  onNew,
  onDuplicate,
}: {
  rows: readonly JevListRow[];
  base: string;
  canWrite: boolean;
  onNew: () => void;
  /** D-262: duplicate a decision agent; absent without `agents:write`. */
  onDuplicate?: ((jevId: string) => void) | undefined;
}) {
  if (rows.length === 0) {
    return (
      <EmptyState
        icon={ListChecks}
        headingLevel={2}
        title={JEV_COPY.emptyList}
        description={JEV_COPY.emptyListBody}
        action={
          canWrite ? (
            <Button onClick={onNew}>
              <Plus aria-hidden="true" />
              New decision agent
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <ul
      aria-label="Decision agents"
      className="grid grid-cols-1 gap-4 sm:grid-cols-[repeat(2,minmax(0,1fr))] xl:grid-cols-[repeat(3,minmax(0,1fr))]"
    >
      {rows.map((jev) => (
        <li key={jev.id} className="min-w-0">
          <JevCard
            jev={jev}
            href={`${base}/agents/${encodeURIComponent(jev.id)}`}
            onDuplicate={onDuplicate ? () => onDuplicate(jev.id) : undefined}
          />
        </li>
      ))}
    </ul>
  );
}

function JevCard({
  jev,
  href,
  onDuplicate,
}: {
  jev: JevListRow;
  href: string;
  onDuplicate?: (() => void) | undefined;
}) {
  const ruleCount = jev.rules.rules.length;
  return (
    <article
      data-agent-id={jev.id}
      className="relative flex h-full flex-col rounded-[10px] border bg-card text-card-foreground shadow-xs transition-colors focus-within:ring-2 focus-within:ring-ring hover:border-foreground/20"
    >
      <div className="flex items-start gap-3 px-4 pt-4">
        <span
          aria-hidden="true"
          className="flex size-9 flex-none items-center justify-center rounded-[10px] bg-agent-bg text-agent"
        >
          <ListChecks className="size-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-semibold text-[14.5px]">
            <Link
              href={href}
              className="outline-none after:absolute after:inset-0 after:rounded-[10px] after:content-['']"
            >
              {jev.name}
            </Link>
          </h2>
          <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            <Badge variant="outline" className="flex-none px-1.5 py-0 font-normal">
              <span className="sr-only">Engine: </span>
              {DECISION_ENGINE_LABELS.jev}
            </Badge>
            <span className="truncate">
              {plural(ruleCount, 'rule')}
              {jev.rules.otherwise ? ' and an otherwise rule' : ''}
            </span>
          </p>
        </div>
        <StatusBadge status={jev.status} />
        {onDuplicate ? <CardMenu name={jev.name} onDuplicate={onDuplicate} /> : null}
      </div>
      <div className="flex flex-1 flex-col gap-2.5 px-4 pt-3 pb-3">
        <p className="line-clamp-3 min-h-[42px] text-[13px] text-muted-foreground">{jev.purpose}</p>
        {jev.subscribes.length + jev.contracts.length > 0 ? (
          <ul aria-label="Listens to and may call" className="flex flex-wrap gap-1">
            {jev.subscribes.map((name) => (
              <li key={`e:${name}`}>
                <Badge variant="outline" className="max-w-[220px] font-mono font-normal">
                  <Zap aria-hidden="true" />
                  <span className="sr-only">Listens to </span>
                  <span className="truncate" title={name}>
                    {name}
                  </span>
                </Badge>
              </li>
            ))}
            {jev.contracts.map((contract) => (
              <li key={`c:${contract.id}`}>
                <Badge variant="agent" className="max-w-[220px] font-mono font-normal">
                  <ScrollText aria-hidden="true" />
                  <span className="sr-only">May call </span>
                  <span className="truncate" title={contract.name}>
                    {contract.name}
                  </span>
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t px-4 py-2.5 text-muted-foreground text-xs">
        <span>{plural(jev.usage.turnsToday, 'turn')} today</span>
        <span className="ml-auto">Free checks, then Jev when a rule asks</span>
      </div>
    </article>
  );
}
