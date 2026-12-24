'use client';

// Confirmation for contract actions (CONVENTIONS §10.2: say what happens). Cancelling, Escape or
// the close button leave everything as it was. The title, description and body stay latched while
// the dialog fades out, so callers can clear their pending item in the same update that closes it.

import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { useReturnFocus } from '../../events/use-return-focus';

export function ConfirmDialog({
  open,
  onOpenChange,
  busy,
  title,
  description,
  confirm,
  destructive = false,
  confirmDisabled = false,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  title: string;
  description: ReactNode;
  confirm: string;
  destructive?: boolean;
  /** Keeps the confirm button disabled, e.g. until a typed confirmation matches. */
  confirmDisabled?: boolean;
  onConfirm: () => void;
  /** Extra content between the description and the buttons (a typed confirmation field). */
  children?: ReactNode;
}) {
  const restoreFocus = useReturnFocus(open);
  const latched = useRef({ title, description, children });
  if (open) latched.current = { title, description, children };
  const shown = open ? { title, description, children } : latched.current;
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>{shown.title}</DialogTitle>
          <DialogDescription>{shown.description}</DialogDescription>
        </DialogHeader>
        {shown.children}
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            onClick={onConfirm}
            disabled={busy || confirmDisabled}
            aria-disabled={busy || confirmDisabled}
          >
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
