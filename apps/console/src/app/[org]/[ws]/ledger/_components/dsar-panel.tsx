'use client';

// Audit ledger, Data subject requests tab (T6.2, FR-95, prototype gov-pages.md §1.5, D-148): find
// a subject by name, email, phone or reservation reference, see what is held, download it as JSON
// and redact it behind a typed REDACT confirmation. The subject key stays in component state and
// action bodies, never in the URL.

import {
  DSAR_CONFIRM_WORD,
  DSAR_LIMITS,
  DSAR_REASONS,
  type DsarReason,
  type DsarSearchResult,
  dsarRedactDescription,
  dsarTotal,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  KpiCard,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { Download, EyeOff, Loader2, ScanSearch } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { exportDsarAction, redactDsarAction, searchDsarAction } from '../../../../../actions/dsar';
import { formatLedgerDateTime } from '../../../../../lib/ledger-ui';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

export interface DsarPanelProps {
  orgSlug: string;
  workspaceId: string;
  workspaceBase: string;
  timeZone: string;
  canRedact: boolean;
  /** Starts Verify integrity (the toast's action after a redaction). */
  onVerify: () => void;
}

interface Found {
  q: string;
  result: DsarSearchResult;
}

function downloadJson(value: unknown, fileName: string) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function DsarPanel({
  orgSlug,
  workspaceId,
  workspaceBase,
  timeZone,
  canRedact,
  onVerify,
}: DsarPanelProps) {
  const params = { org: orgSlug, ws: workspaceId };
  const inputId = useId();
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Found | null>(null);
  const [busy, setBusy] = useState<'search' | 'export' | null>(null);
  const [redactOpen, setRedactOpen] = useState(false);

  async function search(event: FormEvent) {
    event.preventDefault();
    const q = query.trim();
    if (q.length < DSAR_LIMITS.queryMin) {
      toast.error(`Type at least ${DSAR_LIMITS.queryMin} characters`);
      return;
    }
    setBusy('search');
    const result = await searchDsarAction(params, { q });
    setBusy(null);
    if (result.ok) setFound({ q, result: result.value });
    else toast.error(result.fields?.q ?? result.error);
  }

  async function exportSubject() {
    if (!found) return;
    setBusy('export');
    const result = await exportDsarAction(params, { q: found.q });
    setBusy(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    const stamp = result.value.exportedAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    downloadJson(result.value, `subject-access-${workspaceId}-${stamp}.json`);
    toast.success('Subject data exported', {
      description: 'The download holds every record found, grouped by table.',
    });
  }

  const counts = found?.result.counts;
  const total = counts ? dsarTotal(counts) : 0;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader>
          <CardTitle>
            <h2>Find a data subject</h2>
          </CardTitle>
          <CardDescription>
            Search by name, email, phone or reservation reference across events, runs, agent turns,
            approvals, hand-offs and the ledger.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <search>
            <form onSubmit={search} className="flex flex-wrap gap-2" noValidate>
              <div className="relative min-w-[200px] flex-1">
                <ScanSearch
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  id={inputId}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="e.g. Amelia Hart or AA-24811"
                  aria-label="Name, email, phone or reservation reference"
                  autoComplete="off"
                  maxLength={DSAR_LIMITS.queryMax}
                  className="pl-8"
                />
              </div>
              <Button type="submit" disabled={busy !== null}>
                {busy === 'search' ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                Search
              </Button>
            </form>
          </search>

          {found && counts && (
            <section aria-label="Search results" aria-live="polite" className="grid gap-4">
              {total === 0 ? (
                <p className="text-muted-foreground text-sm">
                  No personal data found for “{found.q}” in this workspace.
                </p>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    <KpiCard size="compact" label="Events" value={counts.events} />
                    <KpiCard size="compact" label="Runs" value={counts.runs} />
                    <KpiCard size="compact" label="Agent turns" value={counts.agentTurns} />
                    <KpiCard size="compact" label="Hand-offs" value={counts.handoffs} />
                    <KpiCard size="compact" label="Shadow runs" value={counts.shadowRuns} />
                    <KpiCard size="compact" label="Ledger entries" value={counts.ledger} />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void exportSubject()}
                      disabled={busy !== null}
                    >
                      {busy === 'export' ? (
                        <Loader2 aria-hidden="true" className="animate-spin" />
                      ) : (
                        <Download aria-hidden="true" />
                      )}
                      Export subject data
                    </Button>
                    {canRedact && (
                      <Button
                        type="button"
                        variant="destructive"
                        onClick={() => setRedactOpen(true)}
                        disabled={busy !== null}
                      >
                        <EyeOff aria-hidden="true" />
                        Redact personal data
                      </Button>
                    )}
                  </div>
                  <div className="grid gap-2">
                    <h3 className="font-medium text-sm">Most recent mentions</h3>
                    {found.result.recent.length === 0 ? (
                      <p className="text-[13px] text-muted-foreground">
                        No events mention this subject.
                      </p>
                    ) : (
                      <ul className="grid divide-y rounded-md border">
                        {found.result.recent.map((mention) => (
                          <li
                            key={mention.id}
                            className="flex items-center gap-3 px-3 py-2 text-sm"
                          >
                            <code className="min-w-0 flex-1 truncate font-mono text-[12.5px]">
                              {mention.name}
                            </code>
                            <span className="text-muted-foreground tabular-nums">
                              {formatLedgerDateTime(mention.ts, timeZone)}
                            </span>
                            <Button variant="ghost" size="sm" asChild>
                              <Link
                                href={`${workspaceBase}/events?event=${mention.id}`}
                                aria-label={`Open ${mention.name}`}
                              >
                                Open
                              </Link>
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}
            </section>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2>How redaction works</h2>
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 text-muted-foreground text-sm">
          <p>
            Payloads with personal data are replaced with a redaction record. Each ledger entry
            keeps its payload digest, so the hash chain still verifies and the audit trail stays
            intact.
          </p>
          <p>
            The redaction itself is written to the ledger with who, when and why. Request handling
            follows your data protection process and the 30-day response deadline.
          </p>
        </CardContent>
      </Card>

      {found && counts && canRedact && (
        <RedactDialog
          open={redactOpen}
          onOpenChange={setRedactOpen}
          params={params}
          q={found.q}
          description={dsarRedactDescription(found.q, counts)}
          onRedacted={() => {
            setFound(null);
            setQuery('');
            toast.success('Personal data redacted', {
              description: 'Run Verify integrity to confirm the chain is intact.',
              action: { label: 'Verify', onClick: onVerify },
            });
          }}
        />
      )}
    </div>
  );
}

function RedactDialog({
  open,
  onOpenChange,
  params,
  q,
  description,
  onRedacted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: { org: string; ws: string };
  q: string;
  description: string;
  onRedacted: () => void;
}) {
  const restoreFocus = useReturnFocus(open);
  const reasonId = useId();
  const confirmId = useId();
  const errorId = useId();
  const hintId = useId();
  const confirmRef = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState<DsarReason>('erasure_request');
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setTyped('');
      setError(undefined);
      setReason('erasure_request');
    }
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (typed !== DSAR_CONFIRM_WORD) {
      setError(`Type ${DSAR_CONFIRM_WORD} to confirm`);
      confirmRef.current?.focus();
      return;
    }
    setBusy(true);
    const result = await redactDsarAction(params, { q, reason, confirm: typed });
    setBusy(false);
    if (result.ok) {
      onOpenChange(false);
      onRedacted();
    } else {
      setError(result.fields?.confirm ?? result.error);
      confirmRef.current?.focus();
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Redact personal data?</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={reasonId}>Reason</Label>
            <Select value={reason} onValueChange={(value) => setReason(value as DsarReason)}>
              <SelectTrigger id={reasonId} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DSAR_REASONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={confirmId}>
              Type <span className="font-mono">{DSAR_CONFIRM_WORD}</span> to confirm
            </Label>
            <Input
              ref={confirmRef}
              id={confirmId}
              autoComplete="off"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : hintId}
            />
            <span id={hintId} className="sr-only">
              This cannot be undone.
            </span>
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Redact permanently
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
