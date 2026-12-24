'use client';

// Recent calls tab (prototype agents-pages §5, D-119): the newest 50 events with the contract's
// name from any caller, with the first two payload fields and the gateway's verdict. A row opens
// the event sheet. Rows keep their places while the table is being read.

import type { ContractCall } from '@weir/core';
import {
  Badge,
  cn,
  EmptyState,
  SourceLabel,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@weir/ui';
import { Zap } from 'lucide-react';
import { formatDateTime } from '../../../../../lib/events/format';
import { formatRecentTime } from '../../../../../lib/events/recent-time';
import { useHeldRows } from '../_components/use-held-rows';

export function CallsTab({
  calls,
  timeZone,
  onOpen,
}: {
  calls: ContractCall[];
  timeZone: string;
  onOpen: (eventId: string) => void;
}) {
  const held = useHeldRows(calls, (call) => call.id);
  if (held.rows.length === 0) {
    return (
      <EmptyState
        icon={Zap}
        headingLevel={2}
        title="No calls yet"
        description="Calls from agents, the API and MCP clients appear here."
      />
    );
  }
  return (
    <Table
      aria-label="Recent calls"
      onPointerEnter={() => held.setReading('pointer', true)}
      onPointerLeave={() => held.setReading('pointer', false)}
      onFocus={() => held.setReading('focus', true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          held.setReading('focus', false);
        }
      }}
    >
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead>Time</TableHead>
          <TableHead>Caller</TableHead>
          <TableHead className="hidden sm:table-cell">Key fields</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {held.rows.map(({ item, fresh }) => (
          <TableRow
            key={item.id}
            data-event-id={item.id}
            className={cn('cursor-pointer', fresh && 'animate-flash motion-reduce:animate-none')}
            onClick={() => onOpen(item.id)}
          >
            <TableCell className="whitespace-nowrap">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpen(item.id);
                }}
                className="rounded-sm font-mono text-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <time dateTime={item.ts} title={formatDateTime(item.ts, timeZone)}>
                  {formatRecentTime(item.ts, timeZone)}
                </time>
                <span className="sr-only">, open the event</span>
              </button>
              {item.test ? (
                <Badge variant="outline" className="ml-1.5">
                  test
                </Badge>
              ) : null}
            </TableCell>
            <TableCell>
              <SourceLabel
                kind={item.source.kind}
                label={item.source.label}
                className="max-w-[200px]"
              />
            </TableCell>
            <TableCell className="hidden max-w-[320px] truncate font-mono text-xs sm:table-cell">
              {item.keyFields}
            </TableCell>
            <TableCell className="max-w-[280px]">
              <StatusBadge status={item.status} />
              {item.reason ? (
                <div className="mt-0.5 truncate text-muted-foreground text-xs" title={item.reason}>
                  {item.reason}
                </div>
              ) : null}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
