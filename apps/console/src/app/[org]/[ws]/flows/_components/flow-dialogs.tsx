'use client';

// Dialogs shared by the Flows list and the builder (T5.5, prototype build-pages §2.1, §2.2, §2.4;
// FR-60, FR-69, D-12, D-152): New flow, Pause or resume confirmation, and Delete with typed
// confirmation. Each calls its server action and reports back; the service checks again.

import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  toast,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import {
  activeFlowRunsAction,
  deleteFlowAction,
  setFlowPausedAction,
} from '../../../../../actions/flows';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

export interface FlowRef {
  id: string;
  name: string;
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** Pause or resume confirmation (build-pages §2.2). */
export function PauseFlowDialog({
  params,
  flow,
  pause,
  onOpenChange,
  onDone,
}: {
  params: TenantParams;
  flow: FlowRef | null;
  pause: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: (status: 'active' | 'paused') => void;
}) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (!flow) return;
    setBusy(true);
    const result = await setFlowPausedAction(params, flow.id, pause);
    setBusy(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(pause ? 'Flow paused' : 'Flow resumed', { description: flow.name });
    onOpenChange(false);
    onDone(result.value.status === 'paused' ? 'paused' : 'active');
  };
  return (
    <ConfirmDialog
      open={flow !== null}
      onOpenChange={onOpenChange}
      busy={busy}
      title={pause ? `Pause ${flow?.name ?? ''}?` : `Resume ${flow?.name ?? ''}?`}
      description={
        pause
          ? 'New events will not start runs while paused. In-flight runs carry on. Events are still recorded so you can replay them later.'
          : 'New matching events will start runs again.'
      }
      confirm={pause ? 'Pause flow' : 'Resume flow'}
      onConfirm={() => void confirm()}
    />
  );
}

/** Delete with typed confirmation (build-pages §2.4, FR-69). */
export function DeleteFlowDialog({
  params,
  flow,
  onOpenChange,
  onDeleted,
}: {
  params: TenantParams;
  flow: FlowRef | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const open = flow !== null;
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [inFlight, setInFlight] = useState(0);
  const restoreFocus = useReturnFocus(open);
  const inputId = useId();
  const errorId = useId();

  useEffect(() => {
    if (!flow) return;
    setTyped('');
    setError(undefined);
    setInFlight(0);
    let live = true;
    void activeFlowRunsAction(params, flow.id).then((result) => {
      if (live && result.ok) setInFlight(result.value);
    });
    return () => {
      live = false;
    };
  }, [flow, params]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!flow) return;
    if (typed.trim() !== flow.name) {
      setError('Type the flow name exactly to confirm.');
      return;
    }
    setBusy(true);
    const result = await deleteFlowAction(params, flow.id, typed);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    toast.success('Flow deleted', { description: flow.name });
    onOpenChange(false);
    onDeleted();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Delete {flow?.name}?</DialogTitle>
            <DialogDescription>
              {inFlight > 0 ? (
                <>
                  <strong className="text-foreground">
                    {plural(inFlight, 'run')} {inFlight === 1 ? 'is' : 'are'} in flight
                  </strong>{' '}
                  and will finish on their pinned version.{' '}
                </>
              ) : null}
              The flow and its version history are removed. Past runs and ledger entries are kept
              for audit.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={inputId}>
              Type <span className="font-mono">{flow?.name}</span> to confirm
            </Label>
            <Input
              id={inputId}
              autoComplete="off"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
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
              Delete flow
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export { NewFlowDialog } from './new-flow-dialog';
