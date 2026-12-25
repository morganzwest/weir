'use client';

// Inviting on an install that cannot send email (approved first-run mockup, FR-14): the notice on
// Members, and the dialog with the links to pass on. Links are shown once, because Weir keeps only
// a hash of each; "New link" makes another.

import type { InvitationLink } from '@weir/core';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@weir/ui';
import { Check, Copy, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { copyText } from '../../../../../lib/copy-text';
import { linksText } from '../../../../../lib/settings/members-view';

export function EmailNotSetUpNotice() {
  return (
    <Alert variant="warning" role="note">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>Email is not set up on this server</AlertTitle>
      <AlertDescription className="block text-inherit">
        Weir cannot send invitations, password resets or alert emails. When you invite someone, copy
        their link and send it yourself. To turn email on, set{' '}
        <code className="font-mono text-[0.92em]">SMTP_URL</code> and{' '}
        <code className="font-mono text-[0.92em]">EMAIL_FROM</code> on the server and restart Weir.
      </AlertDescription>
    </Alert>
  );
}

export function InvitationLinksDialog({
  links,
  onClose,
}: {
  /** Empty: closed. */
  links: readonly InvitationLink[];
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<ReadonlySet<string>>(new Set());

  async function copy(text: string, urls: string[], done: string) {
    if (await copyText(text, done)) setCopied((current) => new Set([...current, ...urls]));
  }

  const one = links.length === 1;
  return (
    <Dialog open={links.length > 0} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{one ? 'Send this link yourself' : 'Send these links yourself'}</DialogTitle>
          <DialogDescription>
            Email is not set up, so Weir has not sent anything. {one ? 'The' : 'Each'} link works
            once, for 7 days, and is shown only now. Anyone who has the link can join with that
            role.
          </DialogDescription>
        </DialogHeader>
        <ul className="grid min-w-0 divide-y border-y">
          {links.map((link) => {
            const done = copied.has(link.url);
            return (
              <li key={link.url} className="flex min-w-0 items-center gap-3 py-3">
                <div className="grid min-w-0 flex-1 gap-1">
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 truncate font-medium">{link.email}</span>
                    <Badge variant="outline">{link.roleLabel}</Badge>
                  </span>
                  <span className="truncate font-mono text-muted-foreground text-xs">
                    {link.url}
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`${done ? 'Copied' : 'Copy'} the link for ${link.email}`}
                  onClick={() => void copy(link.url, [link.url], 'Link copied')}
                >
                  {done ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                  {done ? 'Copied' : 'Copy'}
                </Button>
              </li>
            );
          })}
        </ul>
        <DialogFooter>
          {one ? null : (
            <Button
              variant="outline"
              onClick={() =>
                void copy(
                  linksText(links),
                  links.map((link) => link.url),
                  'Links copied',
                )
              }
            >
              Copy all
            </Button>
          )}
          <DialogClose asChild>
            <Button>Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
