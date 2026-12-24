'use client';

// The Overview "Needs a person" card (T4.2, SPEC FR-81, FR-82, D-135, D-312, D-314): the oldest pending
// approvals, each decided in place with Approve or Reject (the Approvals page's action; a reject
// asks for the reason first, as there), and the open hand-offs to the team. Live over the
// `approvals` topic, at most every 2 s; a decided item leaves the list at the next refresh.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApprovalListItem } from '@weir/core';
import { APPROVAL_SHEET_PARAM, NEEDS_A_PERSON_MAX } from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Textarea,
  toast,
} from '@weir/ui';
import { CircleCheck, Clock } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { decideApprovalAction, loadApprovalsAction } from '../../../../actions/approvals';
import { liveQueryKey } from '../../../../components/live/live-provider';
import { useLiveRefresh } from '../../../../components/live/use-live-refresh';
import { formatWait } from '../../../../lib/overview/dashboard';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';
import { ApproveWithFieldsDialog } from '../approvals/approval-fields';

const REJECT_NEEDS_COMMENT =
  'Add a reason so the guest reply and audit trail explain the decision.';

const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  hubspot: 'in HubSpot',
  webchat: 'in web chat',
  run: 'from runs',
};

const RISK_LABELS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};

export interface HandoffSummary {
  open: number;
  oldestAt: string | null;
  byChannel: { channel: string; count: number }[];
}

type Decision = 'approved' | 'rejected';

export function NeedsAPerson({
  params,
  base,
  workspaceId,
  initialItems,
  handoffs,
  canDecide,
  className,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  initialItems: ApprovalListItem[];
  handoffs: HandoffSummary;
  canDecide: boolean;
  className?: string;
}) {
  const key = liveQueryKey(workspaceId, 'approvals', 'list', 'pending', NEEDS_A_PERSON_MAX);
  // Throttled to one refresh per 2 s, and only this list (D-146).
  useLiveRefresh('approvals', key);
  const client = useQueryClient();
  const router = useRouter();
  const list = useQuery({
    queryKey: key,
    queryFn: async () => {
      const result = await loadApprovalsAction(params, {
        tab: 'pending',
        limit: NEEDS_A_PERSON_MAX,
      });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    initialData: initialItems,
  });
  const items = list.data;
  const now = useNow(items.length > 0 || handoffs.open > 0, 30_000);
  // Items that arrive live flash once (never on the first render).
  const seen = useRef<Set<string> | null>(null);
  const known = seen.current;
  useEffect(() => {
    seen.current = new Set(items.map((item) => item.id));
  }, [items]);

  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<ApprovalListItem | null>(null);
  // D-314: an approval with fields opens the edit dialog before approving.
  const [editing, setEditing] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const commentId = useId();
  const errorId = useId();

  async function decide(item: ApprovalListItem, decision: Decision, reason?: string) {
    if (busy) return;
    setBusy(item.id);
    const result = await decideApprovalAction(params, item.id, {
      decision,
      ...(reason ? { comment: reason } : {}),
    });
    setBusy(null);
    if (result.ok) {
      const runHref = `${base}/runs/${encodeURIComponent(item.runId)}`;
      toast.success(decision === 'approved' ? 'Approved' : 'Rejected', {
        description: `${item.flowName} resumed. Decision recorded on the ledger.`,
        action: { label: 'View run', onClick: () => router.push(runHref) },
      });
      setRejecting(null);
      setComment('');
      void client.invalidateQueries({ queryKey: liveQueryKey(workspaceId, 'approvals') });
      return;
    }
    if (result.code === 'invalid' && result.fields?.comment) {
      setError(result.fields.comment);
      return;
    }
    setRejecting(null);
    toast.error('Could not record the decision', { description: result.error });
    void client.invalidateQueries({ queryKey: key });
  }

  const waiting = items.length + handoffs.open;
  const oldestHandoff = handoffs.oldestAt ? formatWait(now - Date.parse(handoffs.oldestAt)) : null;
  const channels = handoffs.byChannel
    .map((c) => `${c.count} ${CHANNEL_LABELS[c.channel] ?? c.channel}`)
    .join(', ');

  return (
    <Card data-needs-a-person className={cn('min-w-0', className)}>
      <CardHeader className="flex-nowrap">
        <div className="min-w-0 flex-1">
          <CardTitle>
            <h2>Needs a person</h2>
          </CardTitle>
          <CardDescription>
            {waiting === 0
              ? 'Approvals and hand-offs waiting for the team'
              : `${items.length === NEEDS_A_PERSON_MAX ? `${items.length}+` : items.length} ${items.length === 1 ? 'approval' : 'approvals'} · ${handoffs.open} ${handoffs.open === 1 ? 'hand-off' : 'hand-offs'}`}
          </CardDescription>
        </div>
        <CardAction className="flex flex-none items-center gap-1 self-start">
          {waiting > 0 ? (
            <Badge variant="approval">
              <Clock aria-hidden="true" />
              {waiting} waiting
            </Badge>
          ) : null}
          <Button variant="ghost" size="sm" asChild>
            <Link href={`${base}/approvals`}>View all</Link>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col">
        {items.length === 0 ? (
          <p className="flex items-center justify-center gap-1.5 py-[18px] text-center text-[13px] text-muted-foreground">
            <CircleCheck aria-hidden="true" className="size-4 flex-none text-success" />
            Nothing waiting. Approvals appear here when a flow needs sign-off.
          </p>
        ) : (
          <ul aria-label="Approvals waiting for a person" className="flex flex-col">
            {items.map((item) => {
              const pastSla = item.slaBreachedAt !== null || Date.parse(item.slaDueAt) < now;
              return (
                <li
                  key={item.id}
                  data-approval-id={item.id}
                  className={cn(
                    'flex flex-col gap-2 border-b py-3 first:pt-0 last:border-b-0',
                    known && !known.has(item.id) && 'animate-flash motion-reduce:animate-none',
                  )}
                >
                  <div className="min-w-0">
                    <Link
                      href={`${base}/approvals?${APPROVAL_SHEET_PARAM}=${encodeURIComponent(item.id)}`}
                      className="block truncate rounded-sm font-medium text-[13.5px] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {item.title}
                    </Link>
                    <div className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground text-xs">
                      <span className="truncate">{item.flowName}</span>
                      <span aria-hidden="true">·</span>
                      <span>{RISK_LABELS[item.risk] ?? item.risk} risk</span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1',
                          pastSla && 'font-medium text-danger',
                        )}
                        suppressHydrationWarning
                      >
                        <Clock aria-hidden="true" className="size-3" />
                        {formatWait(now - Date.parse(item.createdAt))}
                        {pastSla ? <span className="sr-only">, past SLA</span> : null}
                      </span>
                    </div>
                  </div>
                  {canDecide ? (
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => {
                          setError(null);
                          setComment('');
                          setRejecting(item);
                        }}
                        aria-label={`Reject ${item.title}`}
                      >
                        Reject
                      </Button>
                      <Button
                        size="xs"
                        disabled={busy !== null}
                        onClick={() =>
                          item.hasFields ? setEditing(item.id) : void decide(item, 'approved')
                        }
                        aria-label={`Approve ${item.title}`}
                      >
                        {busy === item.id ? 'Approving…' : 'Approve'}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <div className="mt-3 flex items-start justify-between gap-3 border-t pt-3 text-[13px]">
          {handoffs.open === 0 ? (
            <p className="text-muted-foreground">No hand-offs open.</p>
          ) : (
            <div className="min-w-0">
              <p className="font-medium">
                {handoffs.open} {handoffs.open === 1 ? 'hand-off' : 'hand-offs'} to the team
              </p>
              <p className="text-muted-foreground text-xs" suppressHydrationWarning>
                {[channels, oldestHandoff ? `oldest ${oldestHandoff}` : null]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          )}
          <Button variant="link" size="sm" className="h-auto flex-none p-0" asChild>
            <Link href={`${base}/handoffs`}>Open</Link>
          </Button>
        </div>
      </CardContent>

      <ApproveWithFieldsDialog
        params={params}
        approvalId={editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        onDecided={(detail) => {
          setEditing(null);
          const runHref = `${base}/runs/${encodeURIComponent(detail.runId)}`;
          toast.success('Approved', {
            description: `${detail.flowName} resumed. Decision recorded on the ledger.`,
            action: { label: 'View run', onClick: () => router.push(runHref) },
          });
          void client.invalidateQueries({ queryKey: liveQueryKey(workspaceId, 'approvals') });
        }}
      />

      <Dialog
        open={rejecting !== null}
        onOpenChange={(open) => {
          if (!open) setRejecting(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reject this request?</DialogTitle>
            <DialogDescription>
              {rejecting
                ? `${rejecting.flowName} resumes on its rejected path, and your reason is recorded on the ledger.`
                : null}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!rejecting) return;
              const text = comment.trim();
              if (text === '') {
                setError(REJECT_NEEDS_COMMENT);
                return;
              }
              void decide(rejecting, 'rejected', text);
            }}
          >
            <Label htmlFor={commentId}>Reason</Label>
            <Textarea
              id={commentId}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              aria-invalid={error !== null}
              aria-describedby={error ? errorId : undefined}
              rows={3}
            />
            {error ? (
              <p id={errorId} className="text-danger text-xs">
                {error}
              </p>
            ) : null}
            <DialogFooter className="mt-2">
              <Button type="button" variant="outline" onClick={() => setRejecting(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="destructive" disabled={busy !== null}>
                {busy ? 'Rejecting…' : 'Reject'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
