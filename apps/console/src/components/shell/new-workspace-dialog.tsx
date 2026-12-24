'use client';

// "New workspace" (T7.9, FR-04, prototype shell §3.1 and gov-pages §4.2, D-159): name, description
// and "Copy guardrail policies from {current workspace}", ticked by default. Shared by the
// workspace switcher and Settings > Workspaces; the service checks `workspaces:manage` again.

import {
  Button,
  Checkbox,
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
import { CircleX, Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { createWorkspaceAction } from '../../actions/settings';

/** Inline error under the name (CONVENTIONS §9), linked by aria-describedby. */
function NameError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

export function NewWorkspaceDialog({
  open,
  onOpenChange,
  params,
  currentName,
  onCreated,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: { org: string; ws: string };
  currentName: string;
  onCreated: (created: { id: string; name: string }) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const base = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [copy, setCopy] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setCopy(true);
      setError(undefined);
    }
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (name.trim().length < 2) {
      setError('Name the workspace');
      return;
    }
    setBusy(true);
    const result = await createWorkspaceAction(params, {
      name,
      description,
      copyPolicies: copy,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.fieldErrors?.name ?? undefined);
      if (!result.fieldErrors?.name) toast.error(result.error);
      return;
    }
    onCreated(result.value);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New workspace</DialogTitle>
            <DialogDescription>
              A workspace has its own agents, flows, events, API keys and ledger.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${base}-name`}>Name</Label>
            <Input
              id={`${base}-name`}
              placeholder="e.g. Staging"
              value={name}
              maxLength={60}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${base}-name-error` : undefined}
            />
            <NameError id={`${base}-name-error`} message={error} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${base}-description`}>Description</Label>
            <Input
              id={`${base}-description`}
              value={description}
              maxLength={200}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id={`${base}-copy`}
              checked={copy}
              onCheckedChange={(checked) => setCopy(checked === true)}
            />
            <Label htmlFor={`${base}-copy`} className="font-normal">
              Copy guardrail policies from {currentName}
            </Label>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
