'use client';

// Sign-out confirmation from the account menu (T1.3, prototype shell §3.4, copy per D-188). The
// form posts the same server action as the /sign-out page, with the same description.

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
import { useFormStatus } from 'react-dom';
import { signOutAction } from '../../actions/auth';
import { signOutDescription } from '../../lib/sign-out-copy';

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} aria-disabled={pending}>
      Sign out
    </Button>
  );
}

export function SignOutDialog({
  hasAuthenticator = false,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  /** The person has an authenticator app (two-factor on). */
  hasAuthenticator?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Sign out?</DialogTitle>
          <DialogDescription>{signOutDescription(hasAuthenticator)}</DialogDescription>
        </DialogHeader>
        <form action={signOutAction}>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <SubmitButton />
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
