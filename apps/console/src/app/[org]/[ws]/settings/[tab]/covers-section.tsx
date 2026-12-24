'use client';

// Settings > Members > Out of office (D-280): Owners and Admins see every active and upcoming
// cover in the organisation and may end one. Ending asks first and says what changes.

import type { CoverView } from '@weir/schemas';
import { COVER_COPY, formatDay } from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { endCoverAction } from '../../../../../actions/alerts';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CoverStateBadge } from '../../profile/[tab]/out-of-office-tab';

export function CoversSection({ params, covers }: { params: TenantParams; covers: CoverView[] }) {
  const router = useRouter();
  const [ending, setEnding] = useState<CoverView | null>(null);
  const [busy, setBusy] = useState(false);

  async function end(cover: CoverView) {
    setBusy(true);
    const result = await endCoverAction(params, cover.id);
    setBusy(false);
    setEnding(null);
    if (result.ok) {
      toast.success(COVER_COPY.ended);
      router.refresh();
    } else {
      toast.error('Could not end the cover', { description: result.error });
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2>Out of office</h2>
          </CardTitle>
          <CardDescription>
            Members who are away and who covers for them. While a cover is active, the cover gets
            the member’s approval alerts and may decide their approvals.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        {covers.length === 0 ? (
          <p className="text-muted-foreground text-sm">No one is away or planning to be.</p>
        ) : (
          <ul className="divide-y rounded-lg border" aria-label="Out-of-office covers">
            {covers.map((cover) => (
              <li key={cover.id} className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
                <span className="min-w-0 flex-1 text-[13.5px]">
                  <span className="font-medium">{cover.userName}</span>{' '}
                  <span className="text-muted-foreground">
                    away {formatDay(cover.startsOn)} to {formatDay(cover.endsOn)}, covered by{' '}
                  </span>
                  <span className="font-medium">{cover.coverName}</span>
                </span>
                {cover.state === 'ended' ? null : <CoverStateBadge state={cover.state} />}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setEnding(cover)}
                  disabled={busy}
                  aria-label={`End cover for ${cover.userName}`}
                >
                  End cover
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <Dialog open={ending !== null} onOpenChange={(open) => (open ? null : setEnding(null))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>End cover for {ending?.userName}?</DialogTitle>
            <DialogDescription>
              {ending
                ? `${ending.coverName} stops getting ${ending.userName}’s approval alerts and can no longer decide approvals for them. ${ending.userName} can set a new cover in their profile.`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEnding(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => (ending ? void end(ending) : undefined)}
              disabled={busy}
            >
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              End cover
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
