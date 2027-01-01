'use client';

// Activity tab (prototype agents-pages §2.6, SPEC FR-47, D-120, D-123): the newest conversation
// turns and agent steps inside durable runs, each with its cost. A turn row opens the event sheet
// for the event that triggered it; a step row opens its run. A turn that called tools lists every
// call in order under its message (D-267).
// Needs `runs:read`.

import type { AgentActivity } from '@weir/core';
import { formatMicroPence, jevMatchLabel } from '@weir/schemas';
import {
  Badge,
  Card,
  CardContent,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@weir/ui';
import {
  ArrowRight,
  Ban,
  CircleAlert,
  MessageSquare,
  PlugZap,
  Scale,
  Wallet,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { formatDateTime, plural } from '../../../../../lib/events/format';
import { formatRecentTime } from '../../../../../lib/events/recent-time';
import { CardHead } from '../../contracts/_components/card-head';
import { JevAnswers } from './jev-answers';

type Turn = AgentActivity['turns'][number];

/** What the turn did (D-123): status always has an icon and a word. */
function TurnOutcome({ turn }: { turn: Turn }) {
  switch (turn.outcome) {
    case 'called_contract':
      return (
        <Badge
          variant="agent"
          className="max-w-[96px] font-mono font-normal sm:max-w-[180px]"
          title={turn.contractName ?? undefined}
        >
          <Zap aria-hidden="true" />
          <span className="truncate">{turn.contractName}</span>
        </Badge>
      );
    case 'blocked':
      return <StatusBadge status="blocked" />;
    case 'failed':
      return <StatusBadge status="failed" />;
    case 'skipped':
      return <StatusBadge status="skipped" />;
    case 'working':
      return <StatusBadge status="running" />;
    case 'over_budget':
      return (
        <Badge variant="warning">
          <Wallet aria-hidden="true" />
          Over budget
        </Badge>
      );
    default:
      return (
        <Badge variant="secondary">
          <MessageSquare aria-hidden="true" />
          Answered
        </Badge>
      );
  }
}

/** The turn's tool calls in order (D-267): each with an icon, and a word when it did not work. */
function ToolCalls({ calls }: { calls: Turn['toolCalls'] }) {
  if (calls.length === 0) return null;
  return (
    <ol
      aria-label="Tool calls in order"
      className="mt-0.5 flex flex-wrap items-center gap-x-1 gap-y-0.5"
    >
      {calls.map((call, i) => {
        const Icon =
          call.outcome === 'blocked'
            ? Ban
            : call.outcome === 'failed' || call.outcome === 'unknown'
              ? CircleAlert
              : call.kind === 'connector'
                ? PlugZap
                : call.kind === 'jev'
                  ? Scale
                  : Zap;
        return (
          <li
            // Calls keep their order; the same contract may be called twice.
            // biome-ignore lint/suspicious/noArrayIndexKey: the position is the identity here
            key={i}
            className="flex min-w-0 items-center gap-1 font-mono text-[11.5px] text-muted-foreground"
          >
            {i > 0 ? <ArrowRight aria-hidden="true" className="size-3 shrink-0" /> : null}
            <Icon
              aria-hidden="true"
              className={
                call.outcome === 'blocked' || call.outcome === 'failed'
                  ? 'size-3 shrink-0 text-danger'
                  : call.outcome === 'unknown'
                    ? 'size-3 shrink-0 text-warning'
                    : 'size-3 shrink-0 text-agent'
              }
            />
            <span className="truncate" title={call.contract}>
              {call.contract}
            </span>
            {call.outcome === 'blocked' || call.outcome === 'failed' ? (
              <span className="font-sans">{call.outcome === 'blocked' ? 'blocked' : 'failed'}</span>
            ) : null}
            {call.outcome === 'unknown' ? <span className="font-sans">result unknown</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

function When({ ts, timeZone }: { ts: string; timeZone: string }) {
  return (
    <time dateTime={ts} title={formatDateTime(ts, timeZone)}>
      {formatRecentTime(ts, timeZone)}
    </time>
  );
}

export function ActivityTab({
  base,
  activity,
  timeZone,
  onOpenEvent,
  conversationHrefFor,
  rulesBased = false,
}: {
  base: string;
  activity: AgentActivity | null;
  timeZone: string;
  /** Opens the event sheet for the event that triggered a turn. */
  onOpenEvent?: ((eventId: string) => void) | undefined;
  /** D-317: a turn in a conversation opens the conversation drawer instead of the event. */
  conversationHrefFor?: ((conversationId: string) => string) | undefined;
  /** D-256: a decision agent, which works only on events (never in flow steps). */
  rulesBased?: boolean;
}) {
  const router = useRouter();
  if (!activity) {
    return (
      <p className="text-[13px] text-muted-foreground">
        Your role cannot see runs, so this agent’s activity is hidden.
      </p>
    );
  }
  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <Card className="min-w-0">
        <CardHead
          title="Conversation turns"
          description={`${plural(activity.turns24h, 'turn')} in 24 hours`}
        />
        <CardContent>
          {activity.turns.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              {rulesBased
                ? 'No turns yet. This decision agent acts when an event it listens to arrives.'
                : 'No conversation turns. This agent only works inside flows.'}
            </p>
          ) : (
            <Table aria-label="Conversation turns">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Time</TableHead>
                  <TableHead>Message</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activity.turns.map((turn) => {
                  const conversation =
                    turn.conversationId && conversationHrefFor
                      ? conversationHrefFor(turn.conversationId)
                      : null;
                  return (
                    <TableRow
                      key={turn.id}
                      data-turn-id={turn.id}
                      className={conversation || onOpenEvent ? 'cursor-pointer' : undefined}
                      onClick={
                        conversation
                          ? () => router.push(conversation, { scroll: false })
                          : onOpenEvent
                            ? () => onOpenEvent(turn.eventId)
                            : undefined
                      }
                    >
                      <TableCell className="whitespace-nowrap">
                        {conversation ? (
                          <Link
                            href={conversation}
                            scroll={false}
                            onClick={(e) => e.stopPropagation()}
                            className="rounded-sm font-mono text-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                          >
                            <When ts={turn.ts} timeZone={timeZone} />
                            <span className="sr-only">, open the conversation</span>
                          </Link>
                        ) : onOpenEvent ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenEvent(turn.eventId);
                            }}
                            className="rounded-sm font-mono text-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                          >
                            <When ts={turn.ts} timeZone={timeZone} />
                            <span className="sr-only">, open the event</span>
                          </button>
                        ) : (
                          <span className="font-mono text-xs">
                            <When ts={turn.ts} timeZone={timeZone} />
                          </span>
                        )}
                      </TableCell>
                      {/* `w-full max-w-0` lets the message take the free width and truncate. */}
                      <TableCell className="w-full max-w-0 text-[13px]">
                        <span className="block truncate" title={turn.message}>
                          {turn.message}
                        </span>
                        <ToolCalls calls={turn.toolCalls} />
                      </TableCell>
                      <TableCell>
                        <TurnOutcome turn={turn} />
                        {turn.rule ? (
                          <span className="mt-0.5 block truncate text-[11.5px] text-muted-foreground">
                            {jevMatchLabel(turn.rule)}
                          </span>
                        ) : null}
                        {turn.rule ? (
                          <JevAnswers
                            rule={turn.rule}
                            tokens={turn.tokensIn}
                            costMicroPence={turn.costMicroPence}
                          />
                        ) : null}
                        <VersionNote version={turn.version} />
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap text-right font-mono text-xs tabular-nums sm:table-cell">
                        {formatMicroPence(turn.costMicroPence)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      {rulesBased ? null : (
        <Card className="min-w-0">
          <CardHead title="Flow steps" description="Decisions made inside durable runs" />
          <CardContent>
            {activity.steps.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">Not used in any flow steps yet.</p>
            ) : (
              <Table aria-label="Flow steps">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Time</TableHead>
                    <TableHead>Flow and step</TableHead>
                    <TableHead>Decision</TableHead>
                    <TableHead className="hidden text-right sm:table-cell">Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {activity.steps.map((step) => (
                    <TableRow key={step.id}>
                      <TableCell className="whitespace-nowrap font-mono text-xs">
                        <Link
                          href={`${base}/runs/${encodeURIComponent(step.runId)}`}
                          className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <When ts={step.ts} timeZone={timeZone} />
                          <span className="sr-only">, open the run</span>
                        </Link>
                      </TableCell>
                      <TableCell className="w-full max-w-0 text-[13px]">
                        <span
                          className="block truncate"
                          title={`${step.flowName} ${step.stepName}`}
                        >
                          {step.flowName}{' '}
                          <span className="text-muted-foreground">{step.stepName}</span>
                        </span>
                      </TableCell>
                      <TableCell>
                        {step.decision ? (
                          <code className="font-mono text-xs">{step.decision}</code>
                        ) : (
                          <StatusBadge status={step.status} />
                        )}
                        <VersionNote version={step.version} />
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap text-right font-mono text-xs tabular-nums sm:table-cell">
                        {formatMicroPence(step.costMicroPence)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

/** D-261: the agent version a turn or step ran with (none before versions began). */
function VersionNote({ version }: { version: number | null }) {
  if (version === null) return null;
  return (
    <span className="mt-0.5 block font-mono text-[11.5px] text-muted-foreground">
      <span className="sr-only">Agent version </span>v{version}
    </span>
  );
}
