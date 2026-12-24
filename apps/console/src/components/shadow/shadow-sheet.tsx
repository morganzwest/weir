'use client';

// The Shadow sheet (D-320): a full-screen sheet that rises from the bottom over any workspace
// page, opened by `?shadow=<id>`. It shows a HubSpot ticket the team handled, one row per guest
// message: the guest's message, the team's reply (solid) and what the agent would have written
// (dashed, agent blue) with the judge's verdict, why, and what it read. Nothing here was sent.
// Header: agent version, "Run again", "Save as agent test" and the five summary tiles. Polled
// while the run is queued or running. Starting, rerunning, changing a verdict and saving a test
// need `agents:write`; reading needs `events:read` (layout).

import { useQuery } from '@tanstack/react-query';
import type { ShadowExchangeView, ShadowRunView } from '@weir/core';
import {
  type AgentTestCase,
  agentTestCaseInputSchema,
  formatShadowDuration,
  readShadowThread,
  SHADOW_COPY,
  SHADOW_VERDICT_LABELS,
  SHADOW_VERDICTS,
  type ShadowResult,
  type ShadowVerdict,
  shadowChannel,
  shadowExchanges,
  shadowTestDraft,
  shadowVerdict,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  Skeleton,
  toast,
} from '@weir/ui';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Database,
  Ellipsis,
  ExternalLink,
  Loader2,
  Lock,
  RotateCcw,
  Zap,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { saveAgentTestAction } from '../../actions/agent-tests';
import { agentHistoryAction, agentPageAction } from '../../actions/agents';
import {
  overrideShadowVerdictAction,
  rerunShadowAction,
  shadowRunAction,
} from '../../actions/shadow';
import { TestCaseDialog } from '../../app/[org]/[ws]/agents/[id]/test-case-dialog';
import { CONVERSATION_COPY } from '../../lib/conversation/drawer';
import {
  SHADOW_DRAFT_VALUE,
  SHADOW_PARAM,
  SHADOW_VERDICT_VARIANT,
  shadowCallLine,
  shadowFooterMeta,
  shadowHref,
  shadowLiveRefs,
  shadowPassages,
  shadowSubline,
  shadowTiles,
  shadowVersionChoice,
  shadowVersionOptions,
  shadowWhen,
} from '../../lib/shadow/sheet';
import type { TenantParams } from '../../server/tenant-context';
import { Passage } from '../conversation/conversation-log';

/** How often the run refetches while it is queued or running. */
const POLL_MS = 2_000;

export interface ShadowSheetProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  canWrite: boolean;
}

function shadowQueryKey(workspaceId: string, id: string | null) {
  return ['ws', workspaceId, 'shadow', id ?? ''] as const;
}

/** Reads `?shadow=` and shows the sheet for it. Mounted once per workspace layout. */
export function ShadowSheetHost(props: ShadowSheetProps) {
  const search = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const shadowRunId = search.get(SHADOW_PARAM);
  const open = useCallback(
    (id: string | null) => {
      router.replace(shadowHref(pathname, search.toString(), id), { scroll: false });
    },
    [router, pathname, search],
  );
  return <ShadowSheet {...props} shadowRunId={shadowRunId} onNavigate={open} />;
}

const VERDICT_ICONS = {
  same: CircleCheck,
  better: ArrowUp,
  worse: ArrowDown,
  handoff: ArrowUpRight,
} as const satisfies Record<ShadowVerdict, unknown>;

export function VerdictChip({ verdict }: { verdict: ShadowVerdict }) {
  const Icon = VERDICT_ICONS[verdict];
  return (
    <Badge variant={SHADOW_VERDICT_VARIANT[verdict]} className="gap-1 font-bold">
      <Icon aria-hidden="true" className="size-3" />
      {SHADOW_VERDICT_LABELS[verdict]}
    </Badge>
  );
}

const firstName = (name: string | null) => (name ? (name.split(/\s+/)[0] ?? name) : null);

function ShadowSheet({
  params,
  base,
  workspaceId,
  timeZone,
  canWrite,
  shadowRunId,
  onNavigate,
}: ShadowSheetProps & { shadowRunId: string | null; onNavigate: (id: string | null) => void }) {
  const query = useQuery({
    queryKey: shadowQueryKey(workspaceId, shadowRunId),
    queryFn: async (): Promise<ShadowRunView> => {
      const result = await shadowRunAction(params, shadowRunId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled: shadowRunId !== null,
    refetchInterval: (q) =>
      q.state.data && (q.state.data.status === 'queued' || q.state.data.status === 'running')
        ? POLL_MS
        : false,
  });
  // Keeps the last run on screen while the sheet animates closed.
  const shown = useRef<ShadowRunView | null>(null);
  if (shadowRunId && query.data) shown.current = query.data;
  const run = shadowRunId ? query.data : shown.current;

  return (
    <Sheet open={shadowRunId !== null} onOpenChange={(open) => !open && onNavigate(null)}>
      <SheetContent
        side="bottom"
        confirmDiscard={false}
        data-testid="shadow-sheet"
        className="top-2 max-h-none rounded-t-[20px] border-t sm:top-8"
      >
        <div
          aria-hidden="true"
          className="mx-auto mt-2.5 h-[5px] w-12 flex-none rounded-full bg-border"
        />
        {query.isError && !run ? (
          <div className="flex flex-col items-start gap-3 px-6 py-8 sm:px-8">
            <SheetTitle className="font-heading text-[20px]">
              Could not load this shadow run
            </SheetTitle>
            <SheetDescription>Check your connection and try again.</SheetDescription>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : !run ? (
          <div className="flex flex-col gap-4 px-6 py-6 sm:px-8" aria-hidden="true">
            <SheetTitle className="sr-only">Loading shadow run</SheetTitle>
            <SheetDescription className="sr-only">{SHADOW_COPY.notSent}</SheetDescription>
            <Skeleton className="h-8 w-2/3" />
            <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
              {[0, 1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-20" />
              ))}
            </div>
            <Skeleton className="h-40 w-full" />
          </div>
        ) : (
          <ShadowBody
            run={run}
            params={params}
            base={base}
            timeZone={timeZone}
            canWrite={canWrite}
            onNavigate={onNavigate}
            onChanged={() => void query.refetch()}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

function ShadowBody({
  run,
  params,
  base,
  timeZone,
  canWrite,
  onNavigate,
  onChanged,
}: {
  run: ShadowRunView;
  params: TenantParams;
  base: string;
  timeZone: string;
  canWrite: boolean;
  onNavigate: (id: string | null) => void;
  onChanged: () => void;
}) {
  const versionId = useId();
  const active = run.status === 'queued' || run.status === 'running';
  const history = useQuery({
    queryKey: ['ws', params.ws, 'agents', 'history', run.agentId, 'shadow'],
    queryFn: async () => {
      const result = await agentHistoryAction(params, run.agentId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled: canWrite,
    staleTime: 60_000,
  });
  const options = shadowVersionOptions(
    history.data?.current ?? run.liveVersion,
    history.data?.versions ?? (run.liveVersion ? [{ version: run.liveVersion }] : []),
    run.hasDraft,
  );
  const ranVersion = run.agentVersion ?? run.liveVersion;
  const [version, setVersion] = useState<string>(
    run.draft && run.hasDraft ? SHADOW_DRAFT_VALUE : ranVersion ? String(ranVersion) : 'live',
  );
  const [busy, setBusy] = useState<'rerun' | 'verdict' | null>(null);

  async function runAgain() {
    setBusy('rerun');
    const result = await rerunShadowAction(
      params,
      run.id,
      shadowVersionChoice(version, history.data?.current ?? run.liveVersion),
    );
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not run it again', { description: result.error });
      return;
    }
    onNavigate(result.value.id);
  }

  async function changeVerdict(index: number, verdict: ShadowVerdict) {
    setBusy('verdict');
    const result = await overrideShadowVerdictAction(params, run.id, { index, verdict });
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not change the verdict', { description: result.error });
      return;
    }
    toast.success('Verdict changed', { description: `Message ${index + 1}` });
    onChanged();
  }

  // "Save as agent test": the first reply that was worse, else the last one.
  const [testFrom, setTestFrom] = useState<number | null>(null);
  const exchanges = useMemo(() => shadowExchanges(readShadowThreadFromView(run)), [run]);
  const draft = useMemo((): AgentTestCase | null => {
    if (testFrom === null) return null;
    const exchange = exchanges[testFrom];
    if (!exchange) return null;
    const parsed = agentTestCaseInputSchema.safeParse(
      shadowTestDraft(exchange, {
        ticketId: run.ticketId,
        timeZone,
        channel: shadowChannel(run.channel),
      }),
    );
    return parsed.success ? parsed.data : null;
  }, [testFrom, exchanges, run.ticketId, run.channel, timeZone]);
  const agentPage = useQuery({
    queryKey: ['ws', params.ws, 'agents', 'page', run.agentId, 'shadow'],
    queryFn: async () => {
      const result = await agentPageAction(params, run.agentId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled: testFrom !== null,
    staleTime: 60_000,
  });
  const defaultTestFrom = () => {
    const worse = run.exchanges.find((e) => e.result && shadowVerdict(e.result) === 'worse');
    return worse?.index ?? Math.max(0, run.exchanges.length - 1);
  };

  const tiles = shadowTiles(run);
  const sub = shadowSubline(run, timeZone);
  const done = run.exchanges.filter((e) => e.result).length;

  return (
    <>
      <header className="flex flex-none flex-col gap-3.5 border-b px-4 pt-3.5 pb-4 pr-14 sm:px-8 sm:pr-16">
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1 basis-[320px]">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <Badge className="gap-1.5 rounded-full bg-foreground font-bold text-background">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  className="size-3"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.4}
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" />
                </svg>
                {SHADOW_COPY.badge}
              </Badge>
              <span className="text-[12px] text-muted-foreground">{SHADOW_COPY.notSent}</span>
              {run.draft ? (
                <span className="text-[12px] text-muted-foreground">· {SHADOW_COPY.ranDraft}</span>
              ) : null}
              {run.batchId ? (
                <a
                  href={`${base}/agents/${run.agentId}/shadow/${run.batchId}`}
                  className="text-[12px] text-agent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {SHADOW_COPY.openBatch}
                </a>
              ) : null}
            </div>
            <SheetTitle className="font-heading font-bold text-[22px] leading-tight tracking-[-0.01em] sm:text-[26px]">
              {SHADOW_COPY.title(run.title, firstName(run.handledBy))}
            </SheetTitle>
            <SheetDescription className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[13px]">
              {sub.map((part, i) => (
                <span key={part}>
                  {i > 0 ? '· ' : ''}
                  {i === 0 && run.ticketId ? (
                    <>
                      HubSpot ticket <code className="font-mono text-[12px]">{run.ticketId}</code>
                    </>
                  ) : (
                    part
                  )}
                </span>
              ))}
              {run.hubspotUrl ? (
                <a
                  href={run.hubspotUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-agent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Open in HubSpot
                  <ExternalLink aria-hidden="true" className="size-3" />
                </a>
              ) : null}
            </SheetDescription>
          </div>
          {canWrite ? (
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor={versionId} className="text-[12px] text-muted-foreground">
                Agent
              </Label>
              <Select value={version} onValueChange={setVersion} disabled={busy !== null}>
                <SelectTrigger id={versionId} className="h-10 min-w-[220px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {run.agentName} · {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                className="h-10"
                disabled={busy !== null || active}
                onClick={() => void runAgain()}
              >
                {busy === 'rerun' ? (
                  <Loader2 aria-hidden="true" className="animate-spin" />
                ) : (
                  <RotateCcw aria-hidden="true" />
                )}
                {SHADOW_COPY.runAgain}
              </Button>
              <Button
                className="h-10"
                disabled={done === 0}
                onClick={() => setTestFrom(defaultTestFrom())}
              >
                {SHADOW_COPY.saveAsTest}
              </Button>
            </div>
          ) : null}
        </div>
        <ul className="grid grid-cols-2 gap-3 md:grid-cols-5" aria-label="Summary">
          {tiles.map((tile) => (
            <li key={tile.key} className="rounded-xl border px-3.5 py-2.5">
              <div className="text-[12px] text-muted-foreground">{tile.label}</div>
              <div className="mt-0.5 font-bold font-heading text-[22px]">{tile.value}</div>
              <div className="line-clamp-2 text-[12px] text-muted-foreground">{tile.note}</div>
            </li>
          ))}
        </ul>
        {active ? (
          <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
            <Loader2
              aria-hidden="true"
              className="size-4 animate-spin text-agent motion-reduce:animate-none"
            />
            {run.status === 'queued' ? SHADOW_COPY.queued : SHADOW_COPY.running(done, run.total)}
          </p>
        ) : null}
        {run.status === 'failed' ? (
          <Alert variant="danger">
            <CircleAlert aria-hidden="true" />
            <AlertTitle>{SHADOW_COPY.failed}</AlertTitle>
            {run.reason ? <AlertDescription>{run.reason}</AlertDescription> : null}
          </Alert>
        ) : null}
      </header>

      <div className="hidden flex-none grid-cols-2 gap-6 border-b px-8 pt-3 pb-2 font-semibold text-[13px] md:grid">
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="size-2.5 rounded-full bg-foreground" />
          {SHADOW_COPY.legendTeam}
        </div>
        <div className="flex items-center gap-2 text-agent">
          <span
            aria-hidden="true"
            className="size-2.5 rounded-full border-2 border-agent border-dashed"
          />
          {SHADOW_COPY.legendAgent}
        </div>
      </div>

      <ol
        className="flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto px-4 py-4 sm:px-8"
        aria-label="Guest messages"
      >
        {run.exchanges.map((exchange) => (
          <ExchangeRow
            key={exchange.index}
            exchange={exchange}
            run={run}
            timeZone={timeZone}
            canWrite={canWrite}
            busy={busy !== null}
            onVerdict={(verdict) => void changeVerdict(exchange.index, verdict)}
            onSaveTest={() => setTestFrom(exchange.index)}
          />
        ))}
      </ol>

      <footer className="flex flex-none flex-wrap items-center gap-3 border-t px-4 py-3 text-[12.5px] text-muted-foreground sm:px-8">
        <Lock aria-hidden="true" className="size-3.5" />
        <span className="min-w-0 flex-1 basis-[320px]">{SHADOW_COPY.footer}</span>
        <span className="font-mono">{shadowFooterMeta(run)}</span>
      </footer>

      {canWrite ? (
        <TestCaseDialog
          open={testFrom !== null && draft !== null}
          onOpenChange={(open) => (open ? null : setTestFrom(null))}
          editing={null}
          draft={draft}
          contracts={agentPage.data?.agent.contracts.map((c) => c.name) ?? []}
          onSave={async ({ input }) => {
            const result = await saveAgentTestAction(params, run.agentId, { test: input });
            if (!result.ok) {
              return { ok: false, error: result.error, fieldErrors: result.fieldErrors };
            }
            toast.success('Test added', {
              description: input.name,
              action: {
                label: 'Open tests',
                onClick: () => window.location.assign(`${base}/agents/${run.agentId}?tab=tests`),
              },
            });
            return { ok: true };
          }}
        />
      ) : null}
    </>
  );
}

/** The thread as the view carries it, for the test draft (history up to each guest message). */
function readShadowThreadFromView(run: ShadowRunView) {
  const messages = run.exchanges.flatMap((e) => [
    { from: 'guest' as const, text: e.guest.text, at: e.guest.at, author: null },
    ...(e.team
      ? [{ from: 'team' as const, text: e.team.text, at: e.team.at, author: e.team.author }]
      : []),
  ]);
  return readShadowThread(messages);
}

function ExchangeRow({
  exchange,
  run,
  timeZone,
  canWrite,
  busy,
  onVerdict,
  onSaveTest,
}: {
  exchange: ShadowExchangeView;
  run: ShadowRunView;
  timeZone: string;
  canWrite: boolean;
  busy: boolean;
  onVerdict: (verdict: ShadowVerdict) => void;
  onSaveTest: () => void;
}) {
  const { guest, team, result } = exchange;
  return (
    <li className="flex flex-col gap-2.5" aria-label={`Guest message ${exchange.index + 1}`}>
      <div className="max-w-[85%] self-center whitespace-pre-wrap break-words rounded-[14px] bg-muted px-3.5 py-2 leading-[1.45] md:max-w-[70%]">
        <span className="text-[12px] text-muted-foreground">
          {run.guestName ?? 'Guest'} · {shadowWhen(guest.at, timeZone)}
        </span>
        <br />
        {guest.text}
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-6">
        <div className="flex flex-col gap-1.5 rounded-[14px] border px-3.5 py-3">
          {team ? (
            <>
              <div className="text-[12px] text-muted-foreground">
                <span className="md:hidden">Team: </span>
                {team.author ?? 'The team'} · {shadowWhen(team.at, timeZone)}
              </div>
              <div className="whitespace-pre-wrap break-words leading-[1.45]">{team.text}</div>
            </>
          ) : (
            <p className="text-muted-foreground">{SHADOW_COPY.noTeamReply}</p>
          )}
        </div>
        <AgentCard
          result={result}
          pending={run.status === 'queued' || run.status === 'running'}
          canWrite={canWrite}
          busy={busy}
          onVerdict={onVerdict}
          onSaveTest={onSaveTest}
        />
      </div>
    </li>
  );
}

function AgentCard({
  result,
  pending,
  canWrite,
  busy,
  onVerdict,
  onSaveTest,
}: {
  result: ShadowResult | null;
  pending: boolean;
  canWrite: boolean;
  busy: boolean;
  onVerdict: (verdict: ShadowVerdict) => void;
  onSaveTest: () => void;
}) {
  const shell =
    'flex flex-col gap-2 rounded-[14px] border-[1.5px] border-agent border-dashed px-3.5 py-3';
  if (!result) {
    return (
      <div className={shell} aria-busy={pending}>
        <span className="text-[12px] text-agent">Agent</span>
        {pending ? (
          <>
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-4 w-2/3" />
          </>
        ) : (
          <p className="text-muted-foreground">{SHADOW_COPY.unreadable}</p>
        )}
      </div>
    );
  }
  if (result.status === 'errored') {
    return (
      <div className={shell}>
        <span className="text-[12px] text-agent">Agent</span>
        <p className="flex items-start gap-2 text-danger">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 flex-none" />
          {result.reason ?? SHADOW_COPY.unreadable}
        </p>
      </div>
    );
  }
  const verdict = shadowVerdict(result);
  const callLine = shadowCallLine(result);
  return (
    <div className={shell}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] text-agent">
          {SHADOW_COPY.wouldReplyIn(formatShadowDuration(result.latencyMs))}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {verdict ? <VerdictChip verdict={verdict} /> : null}
          {canWrite ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  aria-label="Reply actions"
                  disabled={busy}
                >
                  <Ellipsis aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>{SHADOW_COPY.changeVerdict}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={verdict ?? ''}
                  onValueChange={(v) => {
                    const next = SHADOW_VERDICTS.find((x) => x === v);
                    if (next && next !== verdict) onVerdict(next);
                  }}
                >
                  {SHADOW_VERDICTS.map((v) => (
                    <DropdownMenuRadioItem key={v} value={v}>
                      {SHADOW_VERDICT_LABELS[v]}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onSaveTest}>{SHADOW_COPY.saveAsTest}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </span>
      </div>
      {result.reply ? (
        <div className="whitespace-pre-wrap break-words leading-[1.45]">{result.reply}</div>
      ) : (
        <p className="text-muted-foreground">No reply.</p>
      )}
      {callLine ? (
        <p className="flex items-start gap-1.5 text-[12.5px] text-muted-foreground">
          <Zap aria-hidden="true" className="mt-0.5 size-3.5 flex-none text-agent" />
          {callLine}
        </p>
      ) : null}
      <div className="border-t pt-1.5 text-[12.5px] text-muted-foreground">
        {result.why ?? (verdict ? null : SHADOW_COPY.judgeFailed)}
        {result.override ? (
          <span className="mt-0.5 block text-[11.5px]">
            {SHADOW_COPY.changedBy(result.override.byName ?? 'a team member')}
          </span>
        ) : null}
      </div>
      <WhatItRead result={result} />
    </div>
  );
}

/** D-317: the passages and live records a reply read, behind a disclosure. */
function WhatItRead({ result }: { result: ShadowResult }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const passages = shadowPassages(result.retrieved);
  const live = shadowLiveRefs(result.retrieved);
  const count = passages.length + live.length;
  return (
    <div className="text-[12.5px]">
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
        {open ? SHADOW_COPY.hideRead : SHADOW_COPY.showRead(count)}
      </button>
      <div id={panelId} hidden={!open} className="mt-2 flex flex-col gap-2">
        {passages.length > 0 ? (
          <ol className="flex flex-col gap-2" data-testid="passages">
            {passages.map((p) => (
              <Passage key={p.n} passage={p} />
            ))}
          </ol>
        ) : null}
        {live.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="font-medium text-muted-foreground">{CONVERSATION_COPY.live}</p>
            <ul className="flex flex-col gap-1">
              {live.map((ref) => (
                <li key={ref} className="flex items-center gap-2">
                  <Database aria-hidden="true" className="size-3.5 text-agent" />
                  <code className="font-mono text-[11px] text-muted-foreground">{ref}</code>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {count === 0 ? (
          <p className="text-muted-foreground">It read nothing from knowledge.</p>
        ) : null}
        {result.piiMasked > 0 ? (
          <p className="text-muted-foreground">{CONVERSATION_COPY.masked(result.piiMasked)}</p>
        ) : null}
      </div>
    </div>
  );
}
