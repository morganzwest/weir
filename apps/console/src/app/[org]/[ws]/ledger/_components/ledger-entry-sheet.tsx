'use client';

// Entry sheet (T1.9, FR-93, prototype gov-pages.md §1.2): the entry with its per-entry
// verification (recomputed on the server from the stored row and the entry before it), the
// subject link, the correlation filter and the payload or its redaction record.

import { useQuery } from '@tanstack/react-query';
import { ledgerRedactionSchema } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  HashText,
  JsonView,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Skeleton,
} from '@weir/ui';
import { EyeOff, ShieldAlert, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { liveQueryKey } from '../../../../../components/live/live-provider';
import {
  breakReasonText,
  formatLedgerDateTime,
  ledgerSubjectHref,
} from '../../../../../lib/ledger-ui';

import { type EntryDetail, fetchLedgerEntry, LedgerRequestError } from './ledger-client';
import { LedgerTypeBadge } from './ledger-type-badge';

/** Full hashes wrap instead of being cut off (prototype `.hash` in the sheet). */
const FULL_HASH = '[&>span:first-child]:whitespace-normal [&>span:first-child]:break-all';

export function LedgerEntrySheet({
  seq,
  base,
  workspaceBase,
  workspaceId,
  timeZone,
  onClose,
  onCorrelation,
}: {
  seq: number | null;
  base: string;
  workspaceBase: string;
  workspaceId: string;
  timeZone: string;
  onClose: () => void;
  onCorrelation: (correlationId: string) => void;
}) {
  const query = useQuery({
    queryKey: liveQueryKey(workspaceId, 'ledger', 'entry', seq),
    queryFn: ({ signal }) => fetchLedgerEntry(base, seq ?? 0, signal),
    enabled: seq !== null,
    retry: (count, error) => !(error instanceof LedgerRequestError) && count < 2,
  });
  const detail = query.data;

  return (
    <Sheet open={seq !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Entry #{seq}</SheetTitle>
          <SheetDescription className="flex min-h-5 flex-wrap items-center gap-2">
            {detail ? (
              <>
                <LedgerTypeBadge type={detail.entry.type} />
                <span>{formatLedgerDateTime(detail.entry.ts, timeZone)}</span>
              </>
            ) : (
              <span className="sr-only">Loading entry</span>
            )}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          {detail ? (
            <EntryBody
              detail={detail}
              workspaceBase={workspaceBase}
              timeZone={timeZone}
              onCorrelation={onCorrelation}
            />
          ) : query.isError ? (
            <Alert variant="danger">
              <ShieldAlert aria-hidden="true" />
              <AlertTitle>This entry could not be loaded</AlertTitle>
              <AlertDescription>
                {query.error instanceof LedgerRequestError
                  ? query.error.detail
                  : 'Check your connection and try again.'}
              </AlertDescription>
            </Alert>
          ) : (
            <div className="flex flex-col gap-3" aria-busy="true">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-40 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[130px_1fr] gap-3 py-2 max-[480px]:grid-cols-1 max-[480px]:gap-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function EntryBody({
  detail,
  workspaceBase,
  timeZone,
  onCorrelation,
}: {
  detail: EntryDetail;
  workspaceBase: string;
  timeZone: string;
  onCorrelation: (correlationId: string) => void;
}) {
  const { entry, check } = detail;
  const subjectHref = ledgerSubjectHref(workspaceBase, entry.subject, entry.payload);
  const redaction = entry.redacted ? ledgerRedactionSchema.safeParse(entry.payload) : null;

  return (
    <>
      {check.ok ? (
        <Alert variant="success" className="mb-4" data-testid="ledger-entry-check">
          <ShieldCheck aria-hidden="true" />
          <AlertTitle>Hash verified</AlertTitle>
          <AlertDescription>
            Recomputed from the previous hash, sequence, time, type, subject and payload digest.
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="danger" className="mb-4" data-testid="ledger-entry-check">
          <ShieldAlert aria-hidden="true" />
          <AlertTitle>Hash mismatch</AlertTitle>
          <AlertDescription>
            <p>This entry does not match its recorded hash.</p>
            <ul className="mt-1 list-disc pl-4">
              {check.reasons.map((reason) => (
                <li key={reason}>{breakReasonText(reason)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      <dl className="divide-y text-[13.5px]">
        <Row label="Summary">{entry.summary}</Row>
        <Row label="Actor">
          {entry.actor.label} <span className="text-muted-foreground">({entry.actor.kind})</span>
        </Row>
        <Row label="Subject">
          {entry.subject.kind}{' '}
          {subjectHref ? (
            <Link
              href={subjectHref}
              className="break-all font-mono text-[12.5px] underline underline-offset-3 hover:decoration-2"
            >
              {entry.subject.id}
            </Link>
          ) : (
            <span className="break-all font-mono text-[12.5px]">{entry.subject.id}</span>
          )}
        </Row>
        <Row label="Correlation">
          {entry.correlationId ? (
            <Button
              type="button"
              variant="link"
              className="h-auto max-w-full whitespace-normal break-all px-0 text-left font-mono text-xs"
              title="Show entries with this correlation"
              onClick={() => onCorrelation(entry.correlationId ?? '')}
            >
              {entry.correlationId}
            </Button>
          ) : (
            '–'
          )}
        </Row>
        <Row label="Previous hash">
          <HashText value={entry.prevHash} copyable label="previous hash" className={FULL_HASH} />
        </Row>
        <Row label="Payload digest">
          <HashText
            value={entry.payloadHash}
            copyable
            label="payload digest"
            className={FULL_HASH}
          />
        </Row>
        <Row label="Entry hash">
          <HashText value={entry.hash} copyable label="entry hash" className={FULL_HASH} />
        </Row>
      </dl>

      <h3 className="mt-6 mb-2 font-semibold text-sm">Payload</h3>
      {entry.redacted ? (
        <Alert variant="info">
          <EyeOff aria-hidden="true" />
          <AlertTitle>Personal data redacted</AlertTitle>
          <AlertDescription>
            {redaction?.success
              ? `Removed by ${redaction.data.by.label} on ${formatLedgerDateTime(redaction.data.at, timeZone)} for ${redaction.data.reason}. The digest is kept, so the chain still verifies.`
              : 'The digest is kept, so the chain still verifies.'}
          </AlertDescription>
        </Alert>
      ) : (
        <JsonView value={entry.payload} label="Entry payload" />
      )}
    </>
  );
}
