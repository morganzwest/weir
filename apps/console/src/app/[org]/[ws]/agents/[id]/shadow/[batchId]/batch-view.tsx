'use client';

// A Shadow batch's page (D-323): tickets done of the total, the share of replies the same as or
// better than the team's, the counts per verdict, the average first reply against the team's and
// the cost, then every judged reply worst first (each opens its run in the Shadow sheet), and the
// tickets that were skipped with why. Beside it, the batch it is compared with (the one it copied,
// or its newest copy) and "Run these tickets again" with another version. Polled while tickets are
// read from HubSpot or replies written.

import { useQuery } from '@tanstack/react-query';
import type { ShadowBatchView } from '@weir/core';
import {
  formatMicroPence,
  formatShare,
  SHADOW_BATCH_COPY,
  SHADOW_COPY,
  SHADOW_VERDICT_LABELS,
  type ShadowBatchSummary,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Progress,
  toast,
} from '@weir/ui';
import { ArrowLeft, CircleAlert, CircleSlash, Loader2, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { rerunShadowBatchAction, shadowBatchAction } from '../../../../../../../actions/shadow';
import { VerdictChip } from '../../../../../../../components/shadow/shadow-sheet';
import { useOpenShadow } from '../../../../../../../components/shadow/start-shadow';
import {
  ShadowVersionSelect,
  useShadowVersions,
} from '../../../../../../../components/shadow/version-select';
import {
  batchActive,
  batchHref,
  batchProgress,
  batchVersionLabel,
  firstReplyText,
} from '../../../../../../../lib/shadow/batch';
import type { TenantParams } from '../../../../../../../server/tenant-context';

const POLL_MS = 4000;

export function BatchView({
  params,
  base,
  workspaceId,
  canWrite,
  initialBatch,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  canWrite: boolean;
  initialBatch: ShadowBatchView;
}) {
  const query = useQuery({
    queryKey: ['ws', workspaceId, 'shadow', 'batch', initialBatch.id],
    queryFn: async () => {
      const result = await shadowBatchAction(params, initialBatch.id);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    initialData: initialBatch,
    refetchInterval: (q) => (q.state.data && batchActive(q.state.data) ? POLL_MS : false),
  });
  const batch = query.data;
  const { summary } = batch;
  const queued = batch.tickets.filter((t) => t.state !== 'pending').length;
  const active = batchActive(batch);
  const openShadow = useOpenShadow();
  const skipped = batch.tickets.filter((t) => t.state === 'skipped');

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Link
            href={`${base}/agents/${batch.agentId}`}
            className="mb-2 inline-flex items-center gap-1 text-[13px] text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            {batch.agentName}
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="text-agent">
              {SHADOW_COPY.badge}
            </Badge>
            <span className="text-[12px] text-muted-foreground">{SHADOW_BATCH_COPY.safety}</span>
          </div>
          <h1 className="mt-1 break-words font-heading font-bold text-[22px] leading-tight tracking-[-0.01em]">
            {SHADOW_BATCH_COPY.title(batch.agentName, batch.title)}
          </h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {batchVersionLabel(batch)} ·{' '}
            <span aria-live="polite">{batchProgress({ ...batch, queued })}</span>
          </p>
        </div>
        {canWrite ? <RunAgain params={params} base={base} batch={batch} /> : null}
      </div>

      {batch.status === 'failed' ? (
        <p
          role="alert"
          className="flex items-center gap-2 rounded-[10px] border border-danger/40 bg-danger/10 px-3 py-2 text-[13px] text-danger"
        >
          <CircleAlert aria-hidden="true" className="size-4" />
          Failed: {batch.reason ?? 'the batch could not run.'}
        </p>
      ) : null}

      <Progress
        value={summary.total === 0 ? 0 : (summary.done / summary.total) * 100}
        aria-label={SHADOW_BATCH_COPY.progress(summary.done, summary.total)}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="grid content-start gap-4">
          <Tiles summary={summary} />
          <Card>
            <CardHeader>
              <CardTitle>{SHADOW_BATCH_COPY.worstFirst}</CardTitle>
              <CardDescription>
                {summary.judged} {summary.judged === 1 ? 'reply' : 'replies'} judged
              </CardDescription>
            </CardHeader>
            <CardContent>
              {summary.replies.length === 0 ? (
                <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
                  {active ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
                  {SHADOW_BATCH_COPY.noReplies}
                </p>
              ) : (
                <ul className="grid">
                  {summary.replies.map((reply) => (
                    <li
                      key={`${reply.runId}-${reply.index}`}
                      className="flex flex-wrap items-start justify-between gap-3 border-b py-3 first:pt-0 last:border-b-0 last:pb-0"
                    >
                      <div className="grid min-w-0 flex-1 gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <VerdictChip verdict={reply.verdict} />
                          <span className="min-w-0 break-words font-medium text-[13.5px]">
                            {reply.title}
                          </span>
                        </div>
                        <p className="text-[12.5px] text-muted-foreground">
                          {reply.ticketId ? (
                            <>
                              Ticket <code className="font-mono">{reply.ticketId}</code> ·{' '}
                            </>
                          ) : null}
                          Message {reply.index + 1}
                        </p>
                        {reply.why ? <p className="text-[13px]">{reply.why}</p> : null}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openShadow(reply.runId)}
                        aria-label={`${SHADOW_BATCH_COPY.openRun}: ${reply.title}, message ${reply.index + 1}`}
                      >
                        {SHADOW_BATCH_COPY.openRun}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
          {skipped.length > 0 ? (
            <Card>
              <CardHeader>
                <CardTitle>{SHADOW_BATCH_COPY.skipped}</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="grid gap-2 text-[13px]">
                  {skipped.map((t) => (
                    <li key={t.position} className="flex items-start gap-2">
                      <CircleSlash
                        aria-hidden="true"
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      />
                      <span>
                        <span className="font-medium">{SHADOW_BATCH_COPY.skipped}</span>
                        {t.ref ? (
                          <>
                            {' '}
                            <code className="font-mono text-[12px]">{t.ref}</code>
                          </>
                        ) : null}
                        : {t.reason ?? 'no reason recorded'}
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ) : null}
        </div>

        <div className="grid content-start gap-4">
          {batch.compare ? (
            <Card>
              <CardHeader>
                <CardTitle>{SHADOW_BATCH_COPY.compareWith}</CardTitle>
                <CardDescription>
                  <Link
                    href={batchHref(base, batch.agentId, batch.compare.id)}
                    className="text-agent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {batchVersionLabel(batch.compare)}
                  </Link>{' '}
                  on the same tickets
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-2 text-[13px]">
                <CompareRow label={batchVersionLabel(batch)} summary={summary} note="This batch" />
                <CompareRow
                  label={batchVersionLabel(batch.compare)}
                  summary={batch.compare.summary}
                  note="Compared batch"
                />
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Tiles({ summary }: { summary: ShadowBatchSummary }) {
  const tiles = [
    { key: 'better', label: SHADOW_VERDICT_LABELS.better, value: summary.tally.better },
    { key: 'same', label: SHADOW_VERDICT_LABELS.same, value: summary.tally.same },
    { key: 'worse', label: SHADOW_VERDICT_LABELS.worse, value: summary.tally.worse },
    { key: 'handoff', label: SHADOW_VERDICT_LABELS.handoff, value: summary.tally.handoff },
  ] as const;
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Card className="sm:col-span-2 xl:col-span-2">
        <CardContent className="grid gap-1 pt-5">
          <span className="text-[12.5px] text-muted-foreground">
            {SHADOW_BATCH_COPY.shareLabel}
          </span>
          <span className="font-heading font-bold text-[30px] tabular-nums leading-none">
            {formatShare(summary.sameOrBetter)}
          </span>
          <span className="text-[12.5px] text-muted-foreground">
            of {summary.judged} judged {summary.judged === 1 ? 'reply' : 'replies'}
          </span>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="grid gap-1 pt-5">
          <span className="text-[12.5px] text-muted-foreground">
            {SHADOW_BATCH_COPY.firstReply}
          </span>
          <span className="font-medium text-[14px]">{firstReplyText(summary.firstReply)}</span>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="grid gap-1 pt-5">
          <span className="text-[12.5px] text-muted-foreground">{SHADOW_BATCH_COPY.cost}</span>
          <span className="font-medium text-[14px] tabular-nums">
            {formatMicroPence(summary.costMicroPence)}
          </span>
        </CardContent>
      </Card>
      {tiles.map((t) => (
        <Card key={t.key}>
          <CardContent className="grid gap-1 pt-5">
            <span className="text-[12.5px] text-muted-foreground">{t.label}</span>
            <span className="font-heading font-bold text-[22px] tabular-nums leading-none">
              {t.value}
            </span>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function CompareRow({
  label,
  summary,
  note,
}: {
  label: string;
  summary: ShadowBatchSummary;
  note: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b pb-2 last:border-b-0 last:pb-0">
      <span>
        <span className="font-medium">{label}</span>{' '}
        <span className="text-muted-foreground">{note}</span>
      </span>
      <span className="text-right tabular-nums">
        {formatShare(summary.sameOrBetter)}
        <span className="block text-[12px] text-muted-foreground">
          {summary.tally.worse} worse · {summary.tally.handoff} handed off
        </span>
      </span>
    </div>
  );
}

function RunAgain({
  params,
  base,
  batch,
}: {
  params: TenantParams;
  base: string;
  batch: ShadowBatchView;
}) {
  const router = useRouter();
  const versions = useShadowVersions(params, batch.agentId, {
    hasDraft: batch.hasDraft,
    enabled: true,
  });
  const [version, setVersion] = useState<string | null>(null);
  const picked = versions.picked(version);
  const [busy, setBusy] = useState(false);

  async function runAgain() {
    setBusy(true);
    const result = await rerunShadowBatchAction(params, batch.id, versions.choice(picked));
    setBusy(false);
    if (!result.ok) {
      toast.error('Could not run the tickets again', { description: result.error });
      return;
    }
    router.push(batchHref(base, batch.agentId, result.value.id));
  }

  return (
    <div className="grid w-full gap-2 sm:w-[280px]">
      <ShadowVersionSelect
        value={picked}
        onChange={setVersion}
        options={versions.options}
        disabled={busy}
      />
      <Button variant="outline" disabled={busy} onClick={() => void runAgain()}>
        {busy ? (
          <Loader2 aria-hidden="true" className="animate-spin" />
        ) : (
          <RotateCcw aria-hidden="true" />
        )}
        {SHADOW_BATCH_COPY.runAgain}
      </Button>
      <p className="text-[12px] text-muted-foreground">{SHADOW_BATCH_COPY.runAgainHint}</p>
    </div>
  );
}
