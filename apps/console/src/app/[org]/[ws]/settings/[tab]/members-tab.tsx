'use client';

// Settings > Members (T7.5, FR-14, prototype gov-pages §4.3, D-36, D-160, D-163): active members
// with their role, two-factor and last activity, then open invitations. Owners and Admins change
// roles from the row's select, invite (dialog with several addresses and a role), resend and
// revoke invitations, reset a member's two-factor and remove members. Owner rows are managed by
// Owners only, and nobody manages their own row. "Invite a team member" in the command palette
// opens the dialog (`?invite=1`, D-147). Without email, inviting shows links to pass on instead.

import type { InvitationLink, InvitationRow, MemberRow, MembersView } from '@weir/core';
import {
  INVITE_ROLES,
  type InviteRole,
  invalidEmailsMessage,
  MAX_INVITES_PER_REQUEST,
  MEMBERS_COPY,
  ORG_ROLE_LABELS,
  ORG_ROLES,
  type OrgRole,
  parseEmailList,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  toast,
} from '@weir/ui';
import {
  CircleCheck,
  Copy,
  Ellipsis,
  Loader2,
  Lock,
  Mail,
  Plus,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import {
  changeMemberRoleAction,
  inviteMembersAction,
  removeMemberAction,
  resendInvitationAction,
  resetMemberTwoFactorAction,
  revokeInvitationAction,
} from '../../../../../actions/members';
import { Ago } from '../../../../../components/ago';
import { inviteToast, sortMembers } from '../../../../../lib/settings/members-view';
import { usePaletteIntent } from '../../../../../lib/use-palette-intent';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { EmailNotSetUpNotice, InvitationLinksDialog } from './invitation-links';

export interface MembersTabProps {
  params: { org: string; ws: string };
  view: MembersView;
  canManage: boolean;
  isOwner: boolean;
  /** False: the install has no SMTP settings, so invitations are links to copy. */
  emailConfigured: boolean;
  /** Server time when the page rendered, for "Last active". */
  now: number;
  /** The organisation's time zone, for the full time on hover. */
  timeZone: string;
}

type Pending =
  | { kind: 'owner'; member: MemberRow }
  | { kind: 'reset'; member: MemberRow }
  | { kind: 'remove'; member: MemberRow }
  | { kind: 'revoke'; invitation: InvitationRow }
  | null;

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');

function Avatar({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-8 flex-none place-items-center rounded-full bg-muted font-medium text-xs max-sm:hidden"
    >
      {initials(name) || '?'}
    </span>
  );
}

export function MembersTab({
  params,
  view,
  canManage,
  isOwner,
  emailConfigured,
  now,
  timeZone,
}: MembersTabProps) {
  const router = useRouter();
  const [inviting, setInviting] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [roleBusy, setRoleBusy] = useState<string | null>(null);
  const [linkBusy, setLinkBusy] = useState<string | null>(null);
  const [links, setLinks] = useState<InvitationLink[]>([]);

  usePaletteIntent('invite', () => {
    if (canManage) setInviting(true);
  });

  async function changeRole(member: MemberRow, role: string) {
    if (role === 'owner' && member.role !== 'owner' && pending?.kind !== 'owner') {
      setPending({ kind: 'owner', member });
      return;
    }
    setRoleBusy(member.memberId);
    const result = await changeMemberRoleAction(params, member.memberId, role);
    setRoleBusy(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (result.value.changed) {
      toast.success('Role updated', {
        description: `${member.name} is now ${ORG_ROLE_LABELS[result.value.role]}.`,
      });
    }
    router.refresh();
  }

  async function resend(invitation: InvitationRow) {
    setLinkBusy(invitation.invitationId);
    const result = await resendInvitationAction(params, invitation.invitationId);
    setLinkBusy(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (result.value.link) setLinks([result.value.link]);
    else toast.success('Invite resent', { description: invitation.email });
    router.refresh();
  }

  async function confirmPending() {
    if (!pending) return;
    if (pending.kind === 'owner') {
      setBusy(true);
      await changeRole(pending.member, 'owner');
      setBusy(false);
      setPending(null);
      return;
    }
    setBusy(true);
    const result =
      pending.kind === 'reset'
        ? await resetMemberTwoFactorAction(params, pending.member.memberId)
        : pending.kind === 'remove'
          ? await removeMemberAction(params, pending.member.memberId)
          : await revokeInvitationAction(params, pending.invitation.invitationId);
    setBusy(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (pending.kind === 'reset') {
      toast.success('Two-factor reset', { description: pending.member.name });
    } else if (pending.kind === 'remove') {
      toast.success('Member removed', { description: pending.member.name });
    } else {
      toast.success('Invite revoked', { description: pending.invitation.email });
    }
    setPending(null);
    router.refresh();
  }

  /** Owner rows are managed by Owners only; nobody manages their own row (D-163). */
  const manageable = (member: MemberRow) =>
    canManage && !member.you && (member.role !== 'owner' || isOwner);
  const roleChoices: readonly OrgRole[] = isOwner
    ? ORG_ROLES
    : ORG_ROLES.filter((role) => role !== 'owner');

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 max-w-[640px] text-muted-foreground text-sm">
          Roles: Owner and Admin manage everything; Builders create agents, contracts and flows;
          Approvers decide approvals; Viewers read only.
        </p>
        {canManage ? (
          <Button onClick={() => setInviting(true)}>
            <Plus aria-hidden="true" />
            Invite
          </Button>
        ) : null}
      </div>

      {canManage && !emailConfigured ? <EmailNotSetUpNotice /> : null}

      <div className="min-w-0">
        <Table aria-label="Members">
          <TableHeader>
            <TableRow>
              <TableHead>Member</TableHead>
              <TableHead>Role</TableHead>
              <TableHead className="max-sm:hidden">2FA</TableHead>
              <TableHead className="max-sm:hidden">Last active</TableHead>
              <TableHead className="max-sm:hidden">Status</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortMembers(view.members).map((member) => (
              <TableRow key={member.memberId} data-member-id={member.memberId}>
                <TableCell className="min-w-[120px] max-w-[320px] sm:min-w-[180px]">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={member.name} />
                    <div className="grid min-w-0 gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <span className="truncate">{member.name}</span>
                        {member.you ? <Badge variant="secondary">You</Badge> : null}
                      </span>
                      <span className="truncate text-muted-foreground text-xs">{member.email}</span>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  {manageable(member) ? (
                    <Select
                      value={member.role}
                      onValueChange={(role) => void changeRole(member, role)}
                      disabled={roleBusy === member.memberId}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-[110px] sm:w-[130px]"
                        aria-label={`Role for ${member.name}`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {roleChoices.map((role) => (
                          <SelectItem key={role} value={role}>
                            {ORG_ROLE_LABELS[role]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Badge variant="outline">{ORG_ROLE_LABELS[member.role]}</Badge>
                  )}
                </TableCell>
                <TableCell className="max-sm:hidden">
                  {member.twoFactor === 'off' ? (
                    <span className="inline-flex items-center gap-1 text-danger text-sm">
                      <ShieldAlert aria-hidden="true" className="size-4" />
                      Off
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-sm text-success">
                      <CircleCheck aria-hidden="true" className="size-4" />
                      On
                    </span>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground text-sm max-sm:hidden">
                  {member.lastActiveAt ? (
                    <Ago iso={member.lastActiveAt} now={now} timeZone={timeZone} />
                  ) : (
                    '–'
                  )}
                </TableCell>
                <TableCell className="max-sm:hidden">
                  <StatusBadge status="active" />
                </TableCell>
                <TableCell className="text-right max-sm:px-1">
                  {manageable(member) ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Actions for ${member.name}`}
                        >
                          <Ellipsis aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => setPending({ kind: 'reset', member })}>
                          <Lock aria-hidden="true" />
                          Reset two-factor
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          onSelect={() => setPending({ kind: 'remove', member })}
                        >
                          <Trash2 aria-hidden="true" />
                          Remove from organisation
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {view.invitations.map((invitation) => (
              <TableRow key={invitation.invitationId} data-invitation-id={invitation.invitationId}>
                <TableCell className="min-w-[120px] max-w-[320px] sm:min-w-[180px]">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={invitation.name} />
                    <div className="grid min-w-0 gap-0.5">
                      <span className="truncate font-medium">{invitation.name}</span>
                      <span className="truncate text-muted-foreground text-xs">
                        {invitation.email}
                      </span>
                      <span className="sm:hidden">
                        <StatusBadge status={invitation.status} />
                      </span>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  <Badge variant="outline">{ORG_ROLE_LABELS[invitation.role]}</Badge>
                </TableCell>
                <TableCell className="text-muted-foreground text-sm max-sm:hidden">–</TableCell>
                <TableCell className="text-muted-foreground text-sm max-sm:hidden">–</TableCell>
                <TableCell className="max-sm:hidden">
                  <StatusBadge status={invitation.status} />
                </TableCell>
                <TableCell className="text-right max-sm:px-1">
                  {canManage && !emailConfigured ? (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`New link for ${invitation.email}`}
                      disabled={linkBusy === invitation.invitationId}
                      onClick={() => void resend(invitation)}
                    >
                      <Copy aria-hidden="true" />
                      New link
                    </Button>
                  ) : null}
                  {canManage ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Actions for ${invitation.email}`}
                        >
                          <Ellipsis aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {emailConfigured ? (
                          <>
                            <DropdownMenuItem onSelect={() => void resend(invitation)}>
                              <Mail aria-hidden="true" />
                              Resend invite
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                          </>
                        ) : null}
                        <DropdownMenuItem
                          variant="destructive"
                          onSelect={() => setPending({ kind: 'revoke', invitation })}
                        >
                          <Trash2 aria-hidden="true" />
                          Revoke invite
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <InviteDialog
        open={inviting}
        onOpenChange={setInviting}
        params={params}
        emailConfigured={emailConfigured}
        onDone={() => router.refresh()}
      />
      <InvitationLinksDialog links={links} onClose={() => setLinks([])} />
      <ConfirmDialog
        open={pending?.kind === 'owner'}
        onOpenChange={(open) => !open && setPending(null)}
        busy={busy}
        title={`Make ${pending?.kind === 'owner' ? pending.member.name : ''} an owner?`}
        description="Owners can request full exports and change or remove other owners, including you."
        confirm="Make owner"
        onConfirm={() => void confirmPending()}
      />
      <ConfirmDialog
        open={pending?.kind === 'reset'}
        onOpenChange={(open) => !open && setPending(null)}
        busy={busy}
        title={`Reset 2FA for ${pending?.kind === 'reset' ? pending.member.name : ''}?`}
        description="They must set up an authenticator at next sign-in. They are signed out everywhere now."
        confirm="Reset"
        onConfirm={() => void confirmPending()}
      />
      <ConfirmDialog
        open={pending?.kind === 'remove'}
        onOpenChange={(open) => !open && setPending(null)}
        busy={busy}
        title={`Remove ${pending?.kind === 'remove' ? pending.member.name : ''}?`}
        description="They lose access immediately. Their past actions stay on the ledger."
        confirm="Remove"
        destructive
        onConfirm={() => void confirmPending()}
      />
      <ConfirmDialog
        open={pending?.kind === 'revoke'}
        onOpenChange={(open) => !open && setPending(null)}
        busy={busy}
        title={`Revoke the invite for ${pending?.kind === 'revoke' ? pending.invitation.email : ''}?`}
        description="Their link stops working. You can invite them again later."
        confirm="Revoke invite"
        destructive
        onConfirm={() => void confirmPending()}
      />
    </div>
  );
}

export function InviteDialog({
  open,
  onOpenChange,
  params,
  emailConfigured,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: { org: string; ws: string };
  emailConfigured: boolean;
  onDone: () => void;
}) {
  const ids = { emails: useId(), role: useId(), error: useId() };
  const [emails, setEmails] = useState('');
  const [role, setRole] = useState<InviteRole>('builder');
  const [links, setLinks] = useState<InvitationLink[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  function reset(next: boolean) {
    if (busy) return;
    if (!next) {
      setEmails('');
      setRole('builder');
      setError(undefined);
    }
    onOpenChange(next);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseEmailList(emails);
    const message =
      parsed.invalid.length > 0
        ? invalidEmailsMessage(parsed.invalid)
        : parsed.emails.length === 0
          ? MEMBERS_COPY.emailsRequired
          : parsed.emails.length > MAX_INVITES_PER_REQUEST
            ? MEMBERS_COPY.tooManyEmails
            : undefined;
    if (message) {
      setError(message);
      document.getElementById(ids.emails)?.focus();
      return;
    }
    setBusy(true);
    const result = await inviteMembersAction(params, { emails, role });
    setBusy(false);
    if (!result.ok) {
      setError(result.fieldErrors?.emails ?? result.error);
      return;
    }
    const { sent, alreadyMembers, failed, links: created } = result.value;
    if (failed > 0) {
      toast.error(
        `${failed} invite${failed === 1 ? '' : 's'} could not be emailed. Use Resend invite to try again.`,
      );
    }
    if (created.length > 0) {
      setLinks(created);
    } else {
      const done = inviteToast(sent, alreadyMembers);
      if (done.tone === 'success') toast.success(done.title, { description: done.description });
      else toast(done.title, { description: done.description });
    }
    setEmails('');
    setRole('builder');
    setError(undefined);
    onOpenChange(false);
    onDone();
  }

  return (
    <>
      <Dialog open={open} onOpenChange={reset}>
        <DialogContent>
          <form noValidate onSubmit={(event) => void submit(event)} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Invite members</DialogTitle>
              <DialogDescription>
                {emailConfigured
                  ? 'Each person gets an email with a link that works for 7 days.'
                  : 'Email is not set up, so you get a link to send to each person. Links work for 7 days.'}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor={ids.emails}>Email addresses</Label>
              <Textarea
                id={ids.emails}
                rows={3}
                value={emails}
                onChange={(event) => setEmails(event.target.value)}
                placeholder="name@company.com, other@company.com"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? ids.error : undefined}
              />
              <FieldError id={ids.error} message={error} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={ids.role}>Role</Label>
              <Select value={role} onValueChange={(value) => setRole(value as InviteRole)}>
                <SelectTrigger id={ids.role} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INVITE_ROLES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {ORG_ROLE_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline" disabled={busy}>
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy} aria-disabled={busy}>
                {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                {emailConfigured ? 'Send invites' : 'Create links'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <InvitationLinksDialog links={links} onClose={() => setLinks([])} />
    </>
  );
}
