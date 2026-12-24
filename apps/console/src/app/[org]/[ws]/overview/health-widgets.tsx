'use client';

// Overview widgets about agents, money and the workspace's health (D-312): the agent leaderboard
// with spend against budget, the budget ring, guardrail interventions, ledger integrity, events
// by source with gateway blocks, integrations health, live activity, Jev decisions and knowledge
// sync. Every status is an icon and a word; charts carry a role="img" summary.

import type {
  OverviewEvents,
  OverviewFeedEntry,
  OverviewHealth,
  OverviewIntegration,
  OverviewJev,
  OverviewKnowledgeSource,
} from '@weir/core';
import { Badge, cn, LiveDot, Progress } from '@weir/ui';
import {
  BookOpen,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Pause,
  Plug,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import Link from 'next/link';
import {
  barWidth,
  feedTone,
  formatRate,
  formatSpend,
  sourceLabel,
  syncErrorText,
} from '../../../../lib/overview/dashboard';
import { formatAgoShort } from '../../../../lib/overview/format';
import { formatInteger } from '../../../../lib/runs/format';
import { useFresh, useHeldWhileInside } from './run-widgets';
import { BarList, EmptyNote, WidgetCard } from './widget-parts';

const pounds = (pence: number) => `£${(pence / 100).toFixed(pence % 100 === 0 ? 0 : 2)}`;

export function AgentsWidget({
  base,
  agents,
  budget,
}: {
  base: string;
  agents: OverviewHealth['agents'];
  budget: OverviewHealth['budget'];
}) {
  const calls = agents.reduce((n, a) => n + a.calls, 0);
  return (
    <WidgetCard
      id="agents"
      title="Agents"
      caption="Today, spend vs budget"
      action={{ href: `${base}/agents`, label: 'All agents' }}
      span={7}
    >
      {agents.length === 0 ? (
        <EmptyNote
          icon={Bot}
          title="No agents yet"
          action={{ href: `${base}/agents`, label: 'Create an agent' }}
        >
          Agents act only through the contracts you grant them. Their replies and spend show here.
        </EmptyNote>
      ) : (
        <>
          <div className="-mx-1 overflow-x-auto">
            <table aria-label="Agents today" className="w-full min-w-[520px] text-[13px]">
              <thead>
                <tr className="border-b text-left text-muted-foreground text-xs">
                  <th scope="col" className="px-1 py-2 font-medium">
                    Agent
                  </th>
                  <th scope="col" className="px-1 py-2 font-medium">
                    Model
                  </th>
                  <th scope="col" className="px-1 py-2 text-right font-medium">
                    Replies
                  </th>
                  <th scope="col" className="px-1 py-2 text-right font-medium">
                    Calls
                  </th>
                  <th scope="col" className="px-1 py-2 text-right font-medium">
                    Hand-off
                  </th>
                  <th scope="col" className="px-1 py-2 font-medium">
                    Spend vs budget
                  </th>
                </tr>
              </thead>
              <tbody>
                {agents.map((agent) => {
                  const rate = agent.turns === 0 ? null : agent.handoffs / agent.turns;
                  const budgetPence = agent.dailyBudgetPence;
                  const share =
                    budgetPence && budgetPence > 0
                      ? agent.spendTodayMicroPence / 1_000_000 / budgetPence
                      : 0;
                  return (
                    <tr key={agent.id} data-agent-id={agent.id} className="border-b last:border-0">
                      <td className="px-1 py-2">
                        <span className="flex items-center gap-1.5">
                          <Link
                            href={`${base}/agents/${encodeURIComponent(agent.id)}`}
                            className="truncate rounded-sm font-medium text-agent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {agent.name}
                          </Link>
                          {agent.kind === 'jev' ? <Badge variant="secondary">Jev</Badge> : null}
                        </span>
                      </td>
                      <td className="max-w-[140px] truncate px-1 py-2 text-muted-foreground">
                        {agent.kind === 'jev' ? 'Rules' : (agent.model ?? '–')}
                      </td>
                      <td className="px-1 py-2 text-right tabular-nums">
                        {formatInteger(agent.replies)}
                      </td>
                      <td className="px-1 py-2 text-right tabular-nums">
                        {formatInteger(agent.calls)}
                      </td>
                      <td className="px-1 py-2 text-right tabular-nums">{formatRate(rate)}</td>
                      <td className="px-1 py-2">
                        {budgetPence === null ? (
                          <span className="text-muted-foreground text-xs">No model spend</span>
                        ) : (
                          <span className="flex items-center gap-2">
                            <span
                              aria-hidden="true"
                              className="h-1.5 w-16 flex-none rounded-full bg-muted"
                            >
                              <span
                                className={cn(
                                  'block h-full rounded-full',
                                  share >= 1
                                    ? 'bg-danger'
                                    : share >= 0.8
                                      ? 'bg-warning'
                                      : 'bg-agent',
                                )}
                                style={{ width: `${Math.min(100, share * 100)}%` }}
                              />
                            </span>
                            <span className="whitespace-nowrap tabular-nums">
                              {formatSpend(agent.spendTodayMicroPence)} / {pounds(budgetPence)}
                            </span>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-auto flex flex-wrap gap-x-5 gap-y-1 pt-3 text-muted-foreground text-xs">
            <span>
              Contract calls <strong className="text-foreground">{formatInteger(calls)}</strong>
            </span>
            <span>
              Spend{' '}
              <strong className="text-foreground">
                {formatSpend(budget.todayMicroPence)} of {pounds(budget.dailyBudgetPence)}
              </strong>
            </span>
          </p>
        </>
      )}
    </WidgetCard>
  );
}

export function BudgetWidget({ budget }: { budget: OverviewHealth['budget'] }) {
  const monthly = budget.monthlyLimitPence;
  const usedMicro = monthly !== null ? budget.monthMicroPence : budget.todayMicroPence;
  const limit = monthly ?? budget.dailyBudgetPence;
  const share = limit > 0 ? usedMicro / 1_000_000 / limit : 0;
  const pct = Math.round(share * 100);
  const over = share >= 1;
  const r = 30;
  const circumference = 2 * Math.PI * r;
  const left = Math.max(0, limit - usedMicro / 1_000_000);
  return (
    <WidgetCard
      id="budget"
      title="Budget used"
      caption={monthly !== null ? budget.month : 'Today'}
      span={5}
    >
      {limit === 0 ? (
        <EmptyNote icon={Bot} title="No budget set">
          Give a model agent a daily budget, or add a monthly spend alert in Settings.
        </EmptyNote>
      ) : (
        <div className="flex items-center gap-4">
          <svg
            role="img"
            aria-label={`${pct}% of the ${monthly !== null ? 'monthly' : 'daily'} budget used`}
            viewBox="0 0 80 80"
            className="size-20 flex-none -rotate-90"
          >
            <circle cx="40" cy="40" r={r} fill="none" strokeWidth="9" className="stroke-muted" />
            <circle
              cx="40"
              cy="40"
              r={r}
              fill="none"
              strokeWidth="9"
              strokeLinecap="round"
              strokeDasharray={`${Math.min(1, share) * circumference} ${circumference}`}
              className={over ? 'stroke-danger' : share >= 0.8 ? 'stroke-warning' : 'stroke-agent'}
            />
            <text
              x="40"
              y="40"
              dominantBaseline="central"
              textAnchor="middle"
              className="rotate-90 fill-foreground font-bold font-heading text-[17px]"
              style={{ transformOrigin: '40px 40px' }}
            >
              {pct}%
            </text>
          </svg>
          <div className="min-w-0 text-[13px]">
            <p>
              <strong className="font-bold font-heading text-[20px] tabular-nums">
                {formatSpend(usedMicro)}
              </strong>{' '}
              <span className="text-muted-foreground">of {pounds(limit)}</span>
            </p>
            {monthly !== null ? (
              <p className="text-muted-foreground">
                Today {formatSpend(budget.todayMicroPence)} of {pounds(budget.dailyBudgetPence)}
              </p>
            ) : (
              <p className="text-muted-foreground">
                This month {formatSpend(budget.monthMicroPence)}
              </p>
            )}
            <p
              className={cn(
                'mt-0.5 flex items-center gap-1',
                over ? 'text-danger' : 'text-success',
              )}
            >
              {over ? (
                <CircleX aria-hidden="true" className="size-3.5" />
              ) : (
                <CircleCheck aria-hidden="true" className="size-3.5" />
              )}
              {over ? 'Over budget' : `On track, ${pounds(Math.floor(left * 100) / 100)} left`}
            </p>
          </div>
        </div>
      )}
    </WidgetCard>
  );
}

export function GuardrailsWidget({
  base,
  guardrails,
  rangeName,
}: {
  base: string;
  guardrails: OverviewHealth['guardrails'];
  rangeName: string;
}) {
  const total = guardrails.held + guardrails.masked + guardrails.blocked;
  const diff = total - guardrails.previous;
  const parts = [
    { key: 'held', label: 'Held for a person', value: guardrails.held, tone: 'bg-warning' },
    { key: 'masked', label: 'Personal data masked', value: guardrails.masked, tone: 'bg-info' },
    { key: 'blocked', label: 'Blocked', value: guardrails.blocked, tone: 'bg-danger' },
  ];
  return (
    <WidgetCard
      id="guardrails"
      title="Guardrails"
      caption={rangeName}
      action={{ href: `${base}/guardrails`, label: 'Policies' }}
      span={5}
    >
      <p className="flex items-baseline gap-2">
        <strong className="font-bold font-heading text-[26px] tabular-nums">{total}</strong>
        <span className="text-[13px] text-muted-foreground">
          {total === 1 ? 'intervention' : 'interventions'}
          {diff === 0
            ? ', as many as the period before'
            : `, ${Math.abs(diff)} ${diff > 0 ? 'more' : 'fewer'} than the period before`}
        </span>
      </p>
      {total === 0 ? (
        <p className="mt-2 flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <ShieldCheck aria-hidden="true" className="size-4 text-success" />
          Nothing held, masked or blocked.
        </p>
      ) : (
        <>
          <div aria-hidden="true" className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-muted">
            {parts.map((p) => (
              <span
                key={p.key}
                className={p.tone}
                style={{ width: `${barWidth(p.value, total)}%` }}
              />
            ))}
          </div>
          <ul
            aria-label="Interventions by kind"
            className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs"
          >
            {parts.map((p) => (
              <li key={p.key} className="flex items-center gap-1.5">
                <span aria-hidden="true" className={cn('size-2 rounded-full', p.tone)} />
                {p.label} {p.value}
              </li>
            ))}
          </ul>
        </>
      )}
    </WidgetCard>
  );
}

export function LedgerWidget({
  base,
  ledger,
  rangeName,
  now,
}: {
  base: string;
  ledger: OverviewHealth['ledger'];
  rangeName: string;
  now: number;
}) {
  const checked = ledger.verifiedAt !== null;
  const gaps = ledger.verifiedFailures ?? 0;
  return (
    <WidgetCard
      id="ledger"
      title="Ledger integrity"
      caption={rangeName}
      action={{ href: `${base}/ledger`, label: 'Verify' }}
      span={4}
    >
      <p className="flex flex-wrap items-center gap-2 text-xs">
        {!checked ? (
          <Badge variant="secondary">
            <CircleDashed aria-hidden="true" />
            Not checked yet
          </Badge>
        ) : gaps === 0 ? (
          <Badge variant="success">
            <CircleCheck aria-hidden="true" />
            Chain verified
          </Badge>
        ) : (
          <Badge variant="danger">
            <CircleX aria-hidden="true" />
            Check found problems
          </Badge>
        )}
        {ledger.verifiedAt ? (
          <span className="text-muted-foreground" suppressHydrationWarning>
            {formatAgoShort(ledger.verifiedAt, now)}
          </span>
        ) : null}
      </p>
      <dl className="mt-3 flex gap-6">
        <div>
          <dt className="sr-only">Entries</dt>
          <dd className="font-bold font-heading text-[22px] tabular-nums">
            {formatInteger(ledger.entries)}
          </dd>
          <dd className="text-muted-foreground text-xs">entries</dd>
        </div>
        <div>
          <dt className="sr-only">Problems found</dt>
          <dd className="font-bold font-heading text-[22px] tabular-nums">
            {checked ? formatInteger(gaps) : '–'}
          </dd>
          <dd className="text-muted-foreground text-xs">problems at last check</dd>
        </div>
      </dl>
      {ledger.headHash ? (
        <p className="mt-2 truncate font-mono text-[11.5px] text-muted-foreground">
          head {ledger.headHash.slice(0, 4)} {ledger.headHash.slice(4, 8)}…
          {ledger.headHash.slice(-4)}
        </p>
      ) : null}
    </WidgetCard>
  );
}

export function TrafficWidget({
  events,
  rangeName,
}: {
  events: OverviewEvents;
  rangeName: string;
}) {
  return (
    <WidgetCard
      id="traffic"
      title="Events by source"
      caption={`${rangeName}, ${formatInteger(events.received)}`}
      span={4}
    >
      {events.received === 0 ? (
        <EmptyNote icon={Plug} title="No events yet">
          Events from agents, webhooks, channels and schedules show here by source.
        </EmptyNote>
      ) : (
        <>
          <BarList
            label="Events by source"
            rows={events.bySource.map((s) => ({
              key: s.kind,
              label: sourceLabel(s.kind),
              value: s.count,
              tone: s.kind === 'agent' ? 'bg-agent' : 'bg-muted-foreground',
              labelClassName: s.kind === 'agent' ? 'text-agent' : undefined,
            }))}
          />
          <div className="mt-4 flex items-baseline justify-between border-t pt-3 text-[13px]">
            <h3 className="font-semibold">Gateway blocks by reason</h3>
            <span className="text-muted-foreground text-xs">
              <strong className="text-foreground">{formatInteger(events.blocked)}</strong> blocked
            </span>
          </div>
          {events.blockedByReason.length === 0 ? (
            <p className="mt-2 text-[13px] text-muted-foreground">Nothing blocked.</p>
          ) : (
            <div className="mt-2">
              <BarList
                label="Gateway blocks by reason"
                rows={events.blockedByReason.map((r) => ({
                  key: r.check,
                  label: r.check,
                  value: r.count,
                  tone: r.check === 'Permission' ? 'bg-warning' : 'bg-muted-foreground',
                }))}
              />
            </div>
          )}
        </>
      )}
    </WidgetCard>
  );
}

const HEALTH_STYLE = {
  error: { icon: CircleX, word: 'Error', tile: 'bg-danger-bg text-danger' },
  degraded: { icon: TriangleAlert, word: 'Degraded', tile: 'bg-warning-bg text-warning' },
  untested: { icon: CircleDashed, word: 'Not tested', tile: 'bg-muted text-muted-foreground' },
  paused: { icon: Pause, word: 'Paused', tile: 'bg-muted text-muted-foreground' },
  ok: { icon: CircleCheck, word: 'Connected', tile: 'bg-muted text-success' },
} as const;

const KIND_LABEL: Record<OverviewIntegration['kind'], string> = {
  mcp: 'MCP',
  hubspot: 'HubSpot',
  teams: 'Teams',
  provider: 'Model provider',
};

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google models',
  mistral: 'Mistral',
  azure: 'Azure OpenAI',
};

export function IntegrationsWidget({
  base,
  integrations,
}: {
  base: string;
  integrations: OverviewIntegration[];
}) {
  const count = (h: string) => integrations.filter((i) => i.health === h).length;
  const summary = [
    `${count('ok')} OK`,
    count('degraded') > 0 ? `${count('degraded')} degraded` : null,
    count('error') > 0 ? `${count('error')} ${count('error') === 1 ? 'error' : 'errors'}` : null,
    count('paused') + count('untested') > 0 ? `${count('paused') + count('untested')} idle` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <WidgetCard
      id="integrations"
      title="Integrations health"
      caption="Problems first"
      action={{ href: `${base}/developers/connections`, label: 'Connections' }}
      span={4}
    >
      {integrations.length === 0 ? (
        <EmptyNote
          icon={Plug}
          title="Nothing connected"
          action={{ href: `${base}/developers/connections`, label: 'Add a connection' }}
        >
          Connect a model provider, an MCP server, HubSpot or Teams and their health shows here.
        </EmptyNote>
      ) : (
        <>
          <p className="text-[13px] text-muted-foreground">{summary}</p>
          <ul aria-label="Integrations" className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {integrations.map((i) => {
              const style = HEALTH_STYLE[i.health];
              const Icon = style.icon;
              const name = i.kind === 'provider' ? (PROVIDER_NAMES[i.name] ?? i.name) : i.name;
              return (
                <li
                  key={`${i.kind}:${i.id}`}
                  className={cn('min-w-0 rounded-[10px] px-2.5 py-2 text-xs', style.tile)}
                >
                  <span className="block truncate font-medium text-[13px] text-foreground">
                    {name}
                    <span className="sr-only"> ({KIND_LABEL[i.kind]})</span>
                  </span>
                  <span className="flex items-center gap-1">
                    <Icon aria-hidden="true" className="size-3.5 flex-none" />
                    {i.kind === 'provider' && i.health === 'ok' ? 'Operational' : style.word}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </WidgetCard>
  );
}

const FEED_STYLE = {
  danger: { icon: CircleX, className: 'text-danger' },
  warning: { icon: Clock, className: 'text-warning' },
  agent: { icon: Bot, className: 'text-agent' },
  default: { icon: null, className: '' },
} as const;

export function FeedWidget({
  base,
  feed: liveFeed,
  now,
  live,
}: {
  base: string;
  feed: OverviewFeedEntry[];
  now: number;
  live: boolean;
}) {
  const { value: feed, handlers } = useHeldWhileInside(liveFeed);
  const fresh = useFresh(feed.map((f) => String(f.seq)));
  return (
    <WidgetCard
      id="feed"
      title="Live activity"
      caption={<LiveDot live={live} label={live ? 'Live' : 'Connecting'} />}
      span={4}
    >
      {feed.length === 0 ? (
        <EmptyNote icon={Clock} title="Quiet so far">
          Every event, run, decision and change is recorded on the ledger and shows here as it
          happens.
        </EmptyNote>
      ) : (
        <ol aria-label="Latest ledger entries" className="flex flex-col gap-2" {...handlers}>
          {feed.map((entry) => {
            const style = FEED_STYLE[feedTone(entry.type)];
            const Icon = style.icon;
            return (
              <li
                key={entry.seq}
                className={cn(
                  'rounded-md px-1 text-[13px] leading-snug',
                  fresh(String(entry.seq)) && 'animate-flash motion-reduce:animate-none',
                )}
              >
                <Link
                  href={`${base}/ledger?entry=${entry.seq}`}
                  className={cn(
                    'rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring',
                    style.className,
                  )}
                >
                  {Icon ? (
                    <Icon aria-hidden="true" className="mr-1 inline size-3.5 align-[-2px]" />
                  ) : null}
                  {entry.summary}
                </Link>
                <span className="text-muted-foreground" suppressHydrationWarning>
                  {' '}
                  · {formatAgoShort(entry.ts, now)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </WidgetCard>
  );
}

export function JevWidget({ jev, rangeName }: { jev: OverviewJev; rangeName: string }) {
  const max = Math.max(0, ...jev.bins);
  const label =
    jev.decisions === 0
      ? 'Jev confidence: no decisions yet.'
      : `Jev confidence from 50% to 100% in 5-point bins: ${jev.bins.join(', ')} answers.`;
  return (
    <WidgetCard id="jev" title="Jev decisions" caption={`${rangeName}, confidence`} span={6}>
      {jev.decisions === 0 ? (
        <EmptyNote icon={Bot} title="No decisions yet">
          Decisions by Jev steps and decision agents show here with how sure Jev was.
        </EmptyNote>
      ) : (
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="flex-none">
            <div className="flex gap-6">
              <div>
                <div className="font-bold font-heading text-[26px] tabular-nums">
                  {formatInteger(jev.decisions)}
                </div>
                <div className="text-muted-foreground text-xs">decisions</div>
              </div>
              <div>
                <div className="font-bold font-heading text-[26px] tabular-nums">
                  {formatRate(jev.meanConfidence, 0)}
                </div>
                <div className="text-muted-foreground text-xs">avg. sure</div>
              </div>
            </div>
            {jev.topRule ? (
              <p className="mt-2 text-[13px]">
                Top rule <code className="font-mono text-xs">{jev.topRule}</code>
              </p>
            ) : null}
          </div>
          <div role="img" aria-label={label} className="min-w-0 flex-1">
            <div className="flex h-20 items-end gap-1">
              {jev.bins.map((n, i) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed bins
                  key={i}
                  className="flex-1 rounded-t-sm bg-agent"
                  style={{ height: `${Math.max(n > 0 ? 4 : 1, barWidth(n, max))}%` }}
                />
              ))}
            </div>
            <div className="mt-1 flex justify-between text-[11px] text-muted-foreground">
              <span>50%</span>
              <span>75%</span>
              <span>100%</span>
            </div>
          </div>
        </div>
      )}
    </WidgetCard>
  );
}

function SourceStatus({ source, now }: { source: OverviewKnowledgeSource; now: number }) {
  if (source.health === 'error') {
    return (
      <span className="flex items-center gap-1 text-warning">
        <TriangleAlert aria-hidden="true" className="size-3.5" />
        Stopped
      </span>
    );
  }
  if (source.health === 'syncing') {
    return (
      <span className="flex flex-col gap-1">
        <span className="flex items-center gap-1">
          <RefreshCw aria-hidden="true" className="size-3.5" />
          {source.status === 'indexing' ? `Indexing ${source.progress}%` : 'Syncing'}
        </span>
        {source.status === 'indexing' ? (
          <Progress value={source.progress} aria-label={`${source.name} indexing`} />
        ) : null}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1 text-success" suppressHydrationWarning>
      <CircleCheck aria-hidden="true" className="size-3.5" />
      {source.lastSyncedAt ? `Synced ${formatAgoShort(source.lastSyncedAt, now)}` : 'Ready'}
    </span>
  );
}

export function KnowledgeWidget({
  base,
  knowledge,
  now,
}: {
  base: string;
  knowledge: OverviewHealth['knowledge'];
  now: number;
}) {
  const shown = knowledge.sources.slice(0, 3);
  const rest = knowledge.sources.slice(3);
  const restOk = rest.every((s) => s.health === 'ok');
  return (
    <WidgetCard
      id="knowledge"
      title="Knowledge sync"
      caption={`${formatInteger(knowledge.documents)} documents, ${knowledge.sources.length} ${knowledge.sources.length === 1 ? 'source' : 'sources'}`}
      action={{ href: `${base}/knowledge`, label: 'Knowledge' }}
      span={6}
    >
      {knowledge.sources.length === 0 ? (
        <EmptyNote
          icon={BookOpen}
          title="No knowledge sources"
          action={{ href: `${base}/knowledge`, label: 'Add a source' }}
        >
          Upload documents or connect SharePoint so agents answer from your own material.
        </EmptyNote>
      ) : (
        <ul aria-label="Knowledge sources" className="grid gap-4 text-[13px] sm:grid-cols-3">
          {shown.map((source) => (
            <li key={source.id} className="min-w-0">
              <p className="truncate font-medium">{source.name}</p>
              <SourceStatus source={source} now={now} />
              {source.health === 'error' ? (
                <p className="text-muted-foreground text-xs">{syncErrorText(source.syncError)}</p>
              ) : null}
            </li>
          ))}
          {rest.length > 0 ? (
            <li className="min-w-0 text-muted-foreground">
              <p className="flex items-center gap-1">
                {restOk ? (
                  <CircleCheck aria-hidden="true" className="size-3.5 text-success" />
                ) : (
                  <CircleAlert aria-hidden="true" className="size-3.5 text-warning" />
                )}
                {rest.length} more {rest.length === 1 ? 'source' : 'sources'}{' '}
                {restOk ? 'OK' : 'need a look'}
              </p>
            </li>
          ) : null}
        </ul>
      )}
    </WidgetCard>
  );
}
