'use client';

// Settings > Data and privacy (T7.9, FR-120, prototype gov-pages §4.6, D-159): how the tenant is
// isolated (no customer-managed key, Appendix A gov#20), links to the DSAR and Retention tabs of
// the Audit ledger, and "Request export" for the whole organisation (Owner), confirmed first.

import type { OrgExportStatus } from '@weir/core';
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
  toast,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { requestOrgExportAction } from '../../../../../actions/settings';

export interface PrivacyTabProps {
  params: { org: string; ws: string };
  base: string;
  /** From WEIR_DATA_REGION; the row is left out when the install does not set it. */
  dataRegion: string | undefined;
  timeZone: string;
  initialExport: OrgExportStatus;
  canExport: boolean;
}

function dateIn(iso: string, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(iso));
  }
}

export function PrivacyTab(props: PrivacyTabProps) {
  const { params, base, dataRegion, timeZone, canExport } = props;
  const [exportStatus, setExportStatus] = useState(props.initialExport);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const isolation = [
    ...(dataRegion ? [['Data region', dataRegion] as const] : []),
    ['Encryption', 'AES-256-GCM at rest with a per-organisation data key'],
    ['Model training', 'Never. Prompts go to providers under your keys and their terms.'],
    ['Code sandbox', 'V8 isolates with no database or internet access'],
    [
      'Event bus',
      'Postgres-native queue tables with row level security per organisation; runs checkpoint each step result for replay',
    ],
    ['Approvals', 'In-platform inbox only; no decision can be taken from email or chat links'],
  ] as const;

  async function requestExport() {
    setBusy(true);
    const result = await requestOrgExportAction(params);
    setBusy(false);
    setConfirming(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setExportStatus(result.value);
    toast.success('Export requested', {
      description: 'Whoever runs your Weir server prepares the archive.',
    });
  }

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>
              <h2>Tenant isolation</h2>
            </CardTitle>
            <CardDescription>How Weir keeps this organisation separate.</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-3 text-sm">
            {isolation.map(([term, value]) => (
              <div key={term} className="grid gap-0.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-3">
                <dt className="text-muted-foreground">{term}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>
              <h2>Requests</h2>
            </CardTitle>
            <CardDescription>Data subject requests, retention and full exports.</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <ul className="grid divide-y text-sm">
            <li className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
              <span>Data subject requests</span>
              <Button asChild size="sm" variant="outline">
                <Link href={`${base}/ledger?tab=dsar`} aria-label="Open data subject requests">
                  Open
                </Link>
              </Button>
            </li>
            <li className="flex flex-wrap items-center justify-between gap-3 py-3">
              <span>Retention</span>
              <Button asChild size="sm" variant="outline">
                <Link href={`${base}/ledger?tab=retention`} aria-label="Open retention">
                  Open
                </Link>
              </Button>
            </li>
            <li className="flex flex-wrap items-center justify-between gap-3 py-3 last:pb-0">
              <span className="grid gap-0.5">
                <span>Export all organisation data</span>
                <span className="text-muted-foreground text-xs">
                  {exportStatus.lastRequestedAt
                    ? `Last requested ${dateIn(exportStatus.lastRequestedAt, timeZone)}`
                    : canExport
                      ? 'An archive of every workspace.'
                      : 'Only owners can request a full export.'}
                </span>
              </span>
              {canExport ? (
                <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
                  Request export
                </Button>
              ) : null}
            </li>
          </ul>
        </CardContent>
      </Card>
      <Dialog open={confirming} onOpenChange={(next) => !busy && setConfirming(next)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Request a full export?</DialogTitle>
            <DialogDescription>
              This records a request for whoever runs your Weir server. They prepare an archive of
              every workspace’s agents, flows, contracts, events, runs and ledger, and send the
              owners a download link.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="button" disabled={busy} onClick={() => void requestExport()}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Request export
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
