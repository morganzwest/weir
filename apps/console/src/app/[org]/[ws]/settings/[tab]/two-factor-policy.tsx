'use client';

// Settings > General, card "Two-factor authentication" (prototype gov-pages §4.1 checkbox, T7.2,
// FR-10, D-36, D-37, D-160): "Require two-factor authentication for all members" with Save
// (Owner and Admin), and the members without an authenticator app or a passkey, so admins see who
// will be sent to set-up. Everyone else reads it.

import type { MemberTwoFactorRow } from '@weir/core';
import { ORG_ROLE_LABELS, type OrgRole } from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Label,
  toast,
} from '@weir/ui';
import { CircleCheck, Loader2, ShieldAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { setRequireTwoFactorAction } from '../../../../../actions/two-factor-policy';

export function TwoFactorPolicyCard({
  params,
  requireMfa,
  nonCompliant,
  canManage,
  selfNonCompliant,
}: {
  params: { org: string; ws: string };
  requireMfa: boolean;
  nonCompliant: MemberTwoFactorRow[];
  canManage: boolean;
  /** The admin's own session would be sent to set-up once this is on. */
  selfNonCompliant: boolean;
}) {
  const router = useRouter();
  const [checked, setChecked] = useState(requireMfa);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const id = useId();
  const listId = `${id}-noncompliant`;

  async function save() {
    if (checked === requireMfa) {
      toast('No changes to save');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await setRequireTwoFactorAction(params, { requireMfa: checked });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast.success(
        result.requireMfa ? 'Two-factor required' : 'Two-factor no longer required',
        result.requireMfa && nonCompliant.length > 0
          ? {
              description: `${nonCompliant.length} ${nonCompliant.length === 1 ? 'member is' : 'members are'} asked to set it up next time they open Weir.`,
            }
          : undefined,
      );
      router.refresh();
    } catch {
      setError('Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="max-w-[760px]" role="region" aria-labelledby={`${id}-title`}>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2 id={`${id}-title`}>Two-factor authentication</h2>
          </CardTitle>
          <CardDescription>
            Members without an authenticator app or a passkey are asked to set one up when they next
            open Weir.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Checkbox
              id={`${id}-require`}
              checked={checked}
              disabled={!canManage || busy}
              onCheckedChange={(value) => setChecked(value === true)}
            />
            <Label htmlFor={`${id}-require`} className="font-normal">
              Require two-factor authentication for all members
            </Label>
          </div>
          {canManage && checked && !requireMfa && selfNonCompliant ? (
            <p className="text-muted-foreground text-xs">
              You have not set up two-factor yet, so you will be asked to after saving.
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-danger text-xs">
              {error}
            </p>
          ) : null}
        </div>
        <div className="space-y-2">
          <h3 id={listId} className="font-medium text-sm">
            Members without two-factor
          </h3>
          {nonCompliant.length === 0 ? (
            <p className="flex items-center gap-1.5 text-muted-foreground text-sm">
              <CircleCheck className="size-4 text-success" aria-hidden="true" />
              Every member has an authenticator app or a passkey.
            </p>
          ) : (
            <ul aria-labelledby={listId} className="divide-y rounded-lg border">
              {nonCompliant.map((member) => (
                <li
                  key={member.memberId}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-sm">{member.name}</p>
                    <p className="truncate text-muted-foreground text-xs">
                      {member.email} · {ORG_ROLE_LABELS[member.role as OrgRole] ?? member.role}
                    </p>
                  </div>
                  <span className="inline-flex items-center gap-1 text-danger text-sm">
                    <ShieldAlert className="size-4" aria-hidden="true" />
                    Off
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
      {canManage ? (
        <CardFooter>
          <Button disabled={busy} aria-busy={busy || undefined} onClick={() => void save()}>
            {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            Save
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}
