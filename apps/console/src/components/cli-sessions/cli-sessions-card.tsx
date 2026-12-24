'use client';

// Weir CLI sessions (D-345): where someone is signed in to the CLI, with Sign out. On Profile and
// security a person sees their own sessions in every organisation; on Developers > MCP server
// owners and admins see everyone's in the workspace. Signing out asks first and says what happens.

import { CLI_OAUTH_COPY, CLI_OS_LABELS, type CliOsFamily } from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@weir/ui';
import { Loader2, SquareTerminal } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { revokeCliSessionAction } from '../../actions/cli-sessions';

export interface CliSessionView {
  grantId: string;
  /** "Acme Stays / Operations". */
  where: string;
  os: CliOsFamily;
  cliVersion: string | null;
  /** Shown to owners and admins: whose session it is. */
  who?: string;
  createdAt: string;
  lastUsedAt: string | null;
  endsAt: string;
}

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const when = (iso: string) => day.format(new Date(iso));

export function CliSessionsCard({
  sessions,
  description,
}: {
  sessions: CliSessionView[];
  description: string;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<CliSessionView | null>(null);
  const [pending, startTransition] = useTransition();

  const signOut = (session: CliSessionView) =>
    startTransition(async () => {
      const result = await revokeCliSessionAction({ grantId: session.grantId });
      setConfirming(null);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.message, { description: CLI_OAUTH_COPY.revoked });
      router.refresh();
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Weir CLI sessions</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        {sessions.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No one is signed in to the Weir CLI. Run <code className="font-mono">weir login</code>{' '}
            in a terminal to sign in.
          </p>
        ) : (
          <ul className="divide-y">
            {sessions.map((session) => (
              <li
                key={session.grantId}
                className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <SquareTerminal
                    className="mt-0.5 size-4 shrink-0 text-agent"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="font-medium text-sm">
                      Weir CLI on {CLI_OS_LABELS[session.os]}
                      {session.cliVersion ? ` · ${session.cliVersion}` : ''}
                      {session.who ? ` · ${session.who}` : ''}
                    </p>
                    <p className="text-muted-foreground text-[13px]">
                      {session.where} · signed in {when(session.createdAt)} ·{' '}
                      {session.lastUsedAt
                        ? `last used ${when(session.lastUsedAt)}`
                        : 'not used yet'}{' '}
                      · ends {when(session.endsAt)}
                    </p>
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirming(session)}
                  disabled={pending}
                >
                  Sign out
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => (open ? null : setConfirming(null))}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sign out this CLI session?</DialogTitle>
            <DialogDescription>{CLI_OAUTH_COPY.revoked}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(null)} disabled={pending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => (confirming ? signOut(confirming) : undefined)}
            >
              {pending ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Sign out
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
