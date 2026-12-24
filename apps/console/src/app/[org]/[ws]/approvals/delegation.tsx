'use client';

// Delegation and cover in the approvals inbox (D-279, D-280): the badges that say who an
// approval was handed to or whom the reader covers for, the "Covering for" banner, and the
// Delegate dialog. Delegating does not take the decision away from anyone: the dialog says so.

import type { ApprovalCover, ApprovalListItem, DelegatedApproval } from '@weir/core';
import { COVER_COPY, formatDay, type MemberOption } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { Forward, Loader2, UserCheck, UserRoundCog } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { approvalDelegatesAction, delegateApprovalAction } from '../../../../actions/approvals';
import type { TenantParams } from '../../../../server/tenant-context';

const ROLE_LABELS: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  approver: 'Approver',
};

/** "Delegated to you", "Delegated to {name}" and "Covering for {name}", while pending. */
export function DelegationBadges({
  item,
}: {
  item: Pick<ApprovalListItem, 'delegatedToName' | 'delegatedToYou' | 'coveringFor'>;
}) {
  return (
    <>
      {item.delegatedToYou ? (
        <Badge variant="approval">
          <UserCheck aria-hidden="true" />
          Delegated to you
        </Badge>
      ) : item.delegatedToName ? (
        <Badge variant="outline">
          <Forward aria-hidden="true" />
          Delegated to {item.delegatedToName}
        </Badge>
      ) : null}
      {item.coveringFor ? (
        <Badge variant="info">
          <UserRoundCog aria-hidden="true" />
          {COVER_COPY.coveringFor(item.coveringFor)}
        </Badge>
      ) : null}
    </>
  );
}

/** The inbox banner while the reader covers for someone (D-280). */
export function CoveringBanner({ covers }: { covers: readonly ApprovalCover[] }) {
  if (covers.length === 0) return null;
  return (
    <Alert variant="info" role="status" className="mb-4" data-covering-banner>
      <UserRoundCog aria-hidden="true" />
      <AlertTitle>
        {covers
          .map((cover) => `${COVER_COPY.coveringFor(cover.name)} until ${formatDay(cover.endsOn)}`)
          .join('; ')}
      </AlertTitle>
      <AlertDescription className="text-foreground">
        You get their approval alerts and may decide the approvals they could decide.
      </AlertDescription>
    </Alert>
  );
}

/** "Delegate": hand a pending approval to another member who may decide it (D-279). */
export function DelegateDialog({
  open,
  onOpenChange,
  params,
  approvalId,
  current,
  onDelegated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  approvalId: string;
  /** The name it is delegated to now, if any. */
  current: string | null;
  onDelegated: (result: DelegatedApproval) => void;
}) {
  const [options, setOptions] = useState<MemberOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fieldId = useId();
  const errorId = useId();

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setOptions(null);
    setLoadError(null);
    setChoice('');
    setError(null);
    void approvalDelegatesAction(params, approvalId).then((result) => {
      if (cancelled) return;
      if (result.ok) setOptions(result.value);
      else setLoadError(result.error);
    });
    return () => {
      cancelled = true;
    };
  }, [open, params, approvalId]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!choice) {
      setError('Choose who to delegate this approval to.');
      return;
    }
    setBusy(true);
    const result = await delegateApprovalAction(params, approvalId, { toUserId: choice });
    setBusy(false);
    if (result.ok) {
      toast.success(`Delegated to ${result.value.delegatedToName}`, {
        description: 'They have been told. You can still decide it.',
      });
      onOpenChange(false);
      onDelegated(result.value);
      return;
    }
    setError(result.fields?.toUserId ?? result.error);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>Delegate approval</DialogTitle>
            <DialogDescription>
              Choose a member who may decide it. They are told at once and it shows as delegated to
              them. Anyone who could decide it still can.
              {current ? ` It is delegated to ${current} now.` : ''}
            </DialogDescription>
          </DialogHeader>
          {loadError ? (
            <p className="text-[13px] text-danger" role="alert">
              {loadError}
            </p>
          ) : options === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm" role="status">
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Loading members
            </p>
          ) : options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No other member may decide this approval.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={fieldId}>Delegate to</Label>
              <Select
                value={choice}
                onValueChange={(value) => {
                  setChoice(value);
                  setError(null);
                }}
                disabled={busy}
              >
                <SelectTrigger
                  id={fieldId}
                  className="w-full"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                >
                  <SelectValue placeholder="Choose a member" />
                </SelectTrigger>
                <SelectContent>
                  {options.map((option) => (
                    <SelectItem key={option.userId} value={option.userId}>
                      {option.name} · {ROLE_LABELS[option.role] ?? option.role}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {error ? (
                <p id={errorId} className="text-[13px] text-danger">
                  {error}
                </p>
              ) : null}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !options || options.length === 0}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Delegate
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
