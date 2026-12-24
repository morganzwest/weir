'use client';

// "Remove {name}?" (agents-pages §6, FR-54, D-12, D-121): irreversible, so the source name must be
// typed (CONVENTIONS §10.2). The body names the agents that lose access, or says the index is
// deleted; for a SharePoint source it adds that the connection and its secret go too (D-250).

import { KNOWLEDGE_COPY, type KnowledgeSourceRow, SHAREPOINT_COPY } from '@weir/schemas';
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
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { removeKnowledgeSourceAction } from '../../../../../actions/knowledge';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

function agentList(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function RemoveSourceDialog({
  source,
  onOpenChange,
  params,
  onRemoved,
}: {
  source: KnowledgeSourceRow | null;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  onRemoved: (name: string) => void;
}) {
  const open = source !== null;
  const ids = { input: useId(), error: useId() };
  const restoreFocus = useReturnFocus(open);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const matches = source !== null && typed.trim() === source.name;

  const close = () => {
    setTyped('');
    setError(undefined);
    onOpenChange(false);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!source || !matches) {
      setError('Type the source name exactly as shown.');
      return;
    }
    setBusy(true);
    try {
      const result = await removeKnowledgeSourceAction(params, source.id, typed);
      if (result.ok) {
        onRemoved(source.name);
        close();
        return;
      }
      setError(result.fieldErrors?.confirmation ?? result.error);
    } catch {
      setError('Something went wrong. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && !next && close()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        {source ? (
          <form onSubmit={submit} noValidate className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Remove {source.name}?</DialogTitle>
              <DialogDescription>
                {source.usedBy.length > 0
                  ? KNOWLEDGE_COPY.removeUsed(agentList(source.usedBy.map((a) => a.name)))
                  : KNOWLEDGE_COPY.removeUnused}
                {source.sync ? ` ${SHAREPOINT_COPY.removeConnection}` : null}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor={ids.input}>
                Type <span className="font-mono">{source.name}</span> to confirm
              </Label>
              <Input
                id={ids.input}
                value={typed}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? ids.error : undefined}
                onChange={(e) => {
                  setTyped(e.target.value);
                  setError(undefined);
                }}
              />
              <FieldError id={ids.error} message={error} />
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline" disabled={busy}>
                  Cancel
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="destructive"
                disabled={busy || !matches}
                aria-disabled={busy || !matches}
              >
                {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                Remove source
              </Button>
            </DialogFooter>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
