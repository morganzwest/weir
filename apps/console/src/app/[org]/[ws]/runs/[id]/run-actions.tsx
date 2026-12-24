'use client';

// Run actions (SPEC FR-75, §2.1 `runs:operate`, prototype main-pages.md §6.6, D-104, D-105). Only
// rendered for roles that may operate runs; the services check again. Cancel and Replay confirm
// and say what happens; Retry from failed step re-runs only the failed step (completed steps are
// memoised), so it does not ask (prototype).

import type { RunDetail } from '@weir/core';
import { isActiveRunStatus } from '@weir/schemas';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@weir/ui';
import { Ban, Loader2, Repeat, RotateCcw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { cancelRunAction, replayRunAction, retryRunAction } from '../../../../../actions/runs';
import { pluralise } from '../../../../../lib/runs/format';
import type { TenantParams } from '../../../../../server/tenant-context';

type Busy = 'cancel' | 'retry' | 'replay' | null;

export function RunActions({
  run,
  base,
  params,
  onChanged,
}: {
  run: RunDetail;
  base: string;
  params: TenantParams;
  onChanged: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<Busy>(null);
  const [confirm, setConfirm] = useState<'cancel' | 'replay' | null>(null);
  const active = isActiveRunStatus(run.status);
  const replayVersion =
    !active && !run.flow.deleted && run.flow.currentVersion !== null
      ? run.flow.currentVersion
      : null;

  async function cancel() {
    setBusy('cancel');
    const result = await cancelRunAction(params, run.id);
    setBusy(null);
    setConfirm(null);
    onChanged();
    if (result.ok) toast.success('Run cancelled', { description: run.id });
    else toast.error('Could not cancel the run', { description: result.error });
  }

  async function retry() {
    setBusy('retry');
    const memoised = run.steps.filter((step) => step.status === 'completed').length;
    const result = await retryRunAction(params, run.id);
    setBusy(null);
    onChanged();
    if (result.ok) {
      toast.success('Resuming from the failed step', {
        description: `${pluralise(memoised, 'completed step')} memoised and skipped.`,
      });
    } else {
      toast.error('Could not retry the run', { description: result.error });
    }
  }

  async function replay() {
    setBusy('replay');
    const result = await replayRunAction(params, run.id);
    setBusy(null);
    setConfirm(null);
    if (result.ok) {
      toast.success('Replay started', { description: result.value.runId });
      router.push(`${base}/runs/${encodeURIComponent(result.value.runId)}`);
    } else {
      onChanged();
      toast.error('Could not replay the run', { description: result.error });
    }
  }

  return (
    <>
      {active ? (
        <Button variant="outline" onClick={() => setConfirm('cancel')} disabled={busy !== null}>
          <Ban aria-hidden="true" />
          Cancel run
        </Button>
      ) : null}
      {run.status === 'failed' ? (
        <Button onClick={() => void retry()} disabled={busy !== null} aria-disabled={busy !== null}>
          {busy === 'retry' ? (
            <Loader2 aria-hidden="true" className="animate-spin" />
          ) : (
            <RotateCcw aria-hidden="true" />
          )}
          Retry from failed step
        </Button>
      ) : null}
      {replayVersion !== null ? (
        <Button variant="outline" onClick={() => setConfirm('replay')} disabled={busy !== null}>
          <Repeat aria-hidden="true" />
          Replay on v{replayVersion}
        </Button>
      ) : null}

      <ConfirmDialog
        open={confirm === 'cancel'}
        onOpenChange={(open) => setConfirm(open ? 'cancel' : null)}
        busy={busy === 'cancel'}
        title="Cancel this run?"
        description="The run stops at its current step. Completed steps are not rolled back, and any pending approval is withdrawn."
        dismiss="Keep running"
        confirm="Cancel run"
        destructive
        icon={<Ban aria-hidden="true" />}
        onConfirm={() => void cancel()}
      />
      {replayVersion !== null ? (
        <ConfirmDialog
          open={confirm === 'replay'}
          onOpenChange={(open) => setConfirm(open ? 'replay' : null)}
          busy={busy === 'replay'}
          title={`Replay on v${replayVersion}?`}
          description={`Starts a new run of ${run.flowName} with the same trigger payload, pinned to the current published version (v${replayVersion}). Side effects such as messages and refunds will happen again.`}
          dismiss="Cancel"
          confirm="Start replay"
          icon={<Repeat aria-hidden="true" />}
          onConfirm={() => void replay()}
        />
      ) : null}
    </>
  );
}

function ConfirmDialog({
  open,
  onOpenChange,
  busy,
  title,
  description,
  dismiss,
  confirm,
  destructive = false,
  icon,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  title: string;
  description: string;
  dismiss: string;
  confirm: string;
  destructive?: boolean;
  icon: React.ReactNode;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              {dismiss}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            onClick={onConfirm}
            disabled={busy}
            aria-disabled={busy}
          >
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : icon}
            {confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
