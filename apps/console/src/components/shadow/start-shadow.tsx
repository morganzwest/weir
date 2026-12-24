'use client';

// Starting Shadow mode (D-320). On the Agent page, "Shadow a ticket" asks for a HubSpot ticket ID
// or address; in the conversation drawer and the hand-off sheet, "Shadow this conversation"
// starts at once for a HubSpot conversation and the agent that answered it. Either way the
// Shadow sheet then opens over the current page (`?shadow=<id>`, closing a conversation drawer).
// Needs `agents:write`; the service checks again.

import { SHADOW_COPY } from '@weir/schemas';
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
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useCallback, useId, useState } from 'react';
import { startShadowRunAction } from '../../actions/shadow';
import { FieldError } from '../../app/[org]/[ws]/contracts/_components/field-error';
import { CONVERSATION_PARAM } from '../../lib/conversation/drawer';
import { shadowHref } from '../../lib/shadow/sheet';
import type { TenantParams } from '../../server/tenant-context';
import { ShadowVersionSelect, useShadowVersions } from './version-select';

/** Opens the Shadow sheet over the current page, closing a conversation drawer. */
export function useOpenShadow(): (shadowRunId: string) => void {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  return useCallback(
    (id: string) => {
      const params = new URLSearchParams(search.toString());
      params.delete(CONVERSATION_PARAM);
      router.push(shadowHref(pathname, params.toString(), id), { scroll: false });
    },
    [router, pathname, search],
  );
}

/** "Shadow a ticket" on the Agent page. */
export function StartShadowDialog({
  open,
  onOpenChange,
  params,
  agentId,
  agentName,
  draftNext = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  agentId: string;
  agentName: string;
  /** D-322: the number the agent's draft would be published as, when it has one. */
  draftNext?: number | null;
}) {
  const fieldId = useId();
  const [ticket, setTicket] = useState('');
  const versions = useShadowVersions(params, agentId, {
    hasDraft: draftNext !== null,
    enabled: open,
  });
  const [version, setVersion] = useState<string | null>(null);
  const picked = versions.picked(version);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const openShadow = useOpenShadow();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!ticket.trim()) {
      setError(SHADOW_COPY.ticketInvalid);
      return;
    }
    setBusy(true);
    setError(null);
    const result = await startShadowRunAction(params, {
      agentId,
      ticket,
      ...versions.choice(picked),
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.fieldErrors?.ticket ?? result.error);
      return;
    }
    onOpenChange(false);
    setTicket('');
    openShadow(result.value.id);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{SHADOW_COPY.start}</DialogTitle>
            <DialogDescription>
              {SHADOW_COPY.startHint} {agentName} writes its replies beside the team's.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={fieldId}>{SHADOW_COPY.ticketLabel}</Label>
            <Input
              id={fieldId}
              value={ticket}
              onChange={(e) => {
                setTicket(e.target.value);
                setError(null);
              }}
              placeholder={SHADOW_COPY.ticketPlaceholder}
              autoComplete="off"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${fieldId}-error` : undefined}
            />
            <FieldError id={`${fieldId}-error`} message={error ?? undefined} />
          </div>
          <ShadowVersionSelect
            value={picked}
            onChange={setVersion}
            options={versions.options}
            disabled={busy}
          />
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {SHADOW_COPY.start}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Shadow this conversation": a HubSpot conversation replayed against the agent that answered. */
export function ShadowConversationButton({
  params,
  agentId,
  conversationId,
  size = 'sm',
}: {
  params: TenantParams;
  agentId: string;
  conversationId: string;
  size?: 'sm' | 'default';
}) {
  const [busy, setBusy] = useState(false);
  const openShadow = useOpenShadow();
  async function start() {
    setBusy(true);
    const result = await startShadowRunAction(params, { agentId, ticket: conversationId });
    setBusy(false);
    if (!result.ok) {
      toast.error('Could not start the shadow run', { description: result.error });
      return;
    }
    openShadow(result.value.id);
  }
  return (
    <Button variant="outline" size={size} disabled={busy} onClick={() => void start()}>
      {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
      {SHADOW_COPY.shadowConversation}
    </Button>
  );
}
