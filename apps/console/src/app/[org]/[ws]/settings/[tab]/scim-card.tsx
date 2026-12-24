'use client';

// Settings > Members, "Provisioning (SCIM)" (T7.4, FR-13, ADR 0003, gov#18): the SCIM base URL and
// bearer token for the identity provider (generated and shown once, rotated with an overlapping
// token, revoked with a confirmation that states the consequence), and the groups the identity
// provider pushed, each with a role select that applies at once. Owners and Admins only.

import type { ScimGroupView, ScimSettings, ScimTokenView } from '@weir/core';
import { SCIM_GROUP_ROLES, type ScimGroupRole } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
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
  toast,
} from '@weir/ui';
import { Copy, KeyRound, Loader2, RefreshCw, Trash2, TriangleAlert, Users } from 'lucide-react';
import { useId, useState } from 'react';
import {
  createScimTokenAction,
  revokeScimTokenAction,
  rotateScimTokenAction,
  setScimGroupRoleAction,
} from '../../../../../actions/scim';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { copyText } from '../../contracts/[id]/copy';

type Params = { org: string; ws: string };

const ROLE_LABELS: Record<ScimGroupRole, string> = {
  admin: 'Admin',
  builder: 'Builder',
  approver: 'Approver',
  viewer: 'Viewer',
};
const NO_ROLE = 'none';

const EXPIRY_OPTIONS = [
  { value: '365', days: 365, label: 'In 1 year' },
  { value: '90', days: 90, label: 'In 90 days' },
  { value: '30', days: 30, label: 'In 30 days' },
  { value: 'never', days: null, label: 'Never' },
] as const;

function formatDate(iso: string | null, timeZone: string, empty = 'Never'): string {
  if (!iso) return empty;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

function tokenStatus(token: ScimTokenView, now: number): 'active' | 'revoked' | 'expired' {
  if (token.status === 'revoked') return 'revoked';
  if (token.expiresAt && Date.parse(token.expiresAt) <= now) return 'expired';
  return 'active';
}

export function ScimCard({
  params,
  initial,
  baseUrl,
  timeZone,
  renderedAt,
}: {
  params: Params;
  initial: ScimSettings;
  /** `{public api}/scim/v2`. */
  baseUrl: string;
  timeZone: string;
  renderedAt: number;
}) {
  const ids = useId();
  const [settings, setSettings] = useState(initial);
  const [expiry, setExpiry] = useState<string>('365');
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<ScimTokenView | null>(null);
  const [savingGroup, setSavingGroup] = useState<string | null>(null);

  const active = settings.tokens.filter((t) => t.status === 'active');
  const expiresInDays = EXPIRY_OPTIONS.find((o) => o.value === expiry)?.days ?? null;

  async function generate(rotate?: ScimTokenView) {
    setBusy(true);
    const result = rotate
      ? await rotateScimTokenAction(params, { tokenId: rotate.id, expiresInDays })
      : await createScimTokenAction(params, { expiresInDays });
    setBusy(false);
    if (!result.ok) {
      toast.error('Token not generated', { description: result.error });
      return;
    }
    setSettings(result.value.settings);
    setSecret(result.value.token);
  }

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    const result = await revokeScimTokenAction(params, { tokenId: revoking.id });
    setBusy(false);
    if (!result.ok) {
      toast.error('Token not revoked', { description: result.error });
      return;
    }
    setSettings(result.value);
    setRevoking(null);
    toast.success('SCIM token revoked');
  }

  async function mapGroup(group: ScimGroupView, value: string) {
    const role = value === NO_ROLE ? null : (value as ScimGroupRole);
    setSavingGroup(group.id);
    const result = await setScimGroupRoleAction(params, { groupId: group.id, role });
    setSavingGroup(null);
    if (!result.ok) {
      toast.error('Mapping not saved', { description: result.error });
      return;
    }
    setSettings(result.value.settings);
    const changed = result.value.changedMembers;
    toast.success(
      role ? `${group.displayName} now maps to ${ROLE_LABELS[role]}` : 'Mapping removed',
      {
        description:
          changed === 0
            ? 'No member’s role changed.'
            : `${changed} ${changed === 1 ? 'member’s role' : 'members’ roles'} updated.`,
      },
    );
  }

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2>Provisioning (SCIM)</h2>
          </CardTitle>
          <CardDescription>
            Let your identity provider add, update and remove members, and map its groups to roles.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="grid gap-6">
        <div className="grid gap-1.5">
          <Label htmlFor={`${ids}-url`}>SCIM base URL</Label>
          <div className="flex gap-2">
            <Input id={`${ids}-url`} value={baseUrl} readOnly className="font-mono text-xs" />
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Copy SCIM base URL"
              onClick={() => void copyText(baseUrl, 'SCIM base URL copied')}
            >
              <Copy aria-hidden="true" />
            </Button>
          </div>
        </div>

        <section aria-labelledby={`${ids}-tokens`} className="grid gap-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="grid gap-1">
              <h3 id={`${ids}-tokens`} className="font-medium text-sm">
                Token
              </h3>
              <p className="text-muted-foreground text-xs">
                Paste it into your identity provider as the secret token. Rotating keeps the old
                token working until you revoke it.
              </p>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <div className="grid gap-1.5">
                <Label htmlFor={`${ids}-expiry`} className="text-xs">
                  Expires
                </Label>
                <Select value={expiry} onValueChange={setExpiry}>
                  <SelectTrigger id={`${ids}-expiry`} className="w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {EXPIRY_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {active.length === 0 ? (
                <Button type="button" onClick={() => void generate()} disabled={busy}>
                  {busy ? (
                    <Loader2 aria-hidden="true" className="animate-spin" />
                  ) : (
                    <KeyRound aria-hidden="true" />
                  )}
                  Generate token
                </Button>
              ) : null}
            </div>
          </div>
          {settings.tokens.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No token yet. Generate one to connect Microsoft Entra ID, Okta or another SCIM 2.0
              client.
            </p>
          ) : (
            <Table aria-label="SCIM tokens">
              <TableHeader>
                <TableRow>
                  <TableHead>Token</TableHead>
                  <TableHead className="max-sm:hidden">Created</TableHead>
                  <TableHead className="max-sm:hidden">Last used</TableHead>
                  <TableHead className="max-sm:hidden">Expires</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {settings.tokens.map((token) => {
                  const status = tokenStatus(token, renderedAt);
                  return (
                    <TableRow key={token.id} data-token-id={token.id}>
                      <TableCell className="font-mono text-[12.5px]">{token.prefix}…</TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground max-sm:hidden">
                        {formatDate(token.createdAt, timeZone)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground max-sm:hidden">
                        {formatDate(token.lastUsedAt, timeZone)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground max-sm:hidden">
                        {formatDate(token.expiresAt, timeZone)}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={status} />
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right">
                        {token.status === 'active' ? (
                          <>
                            {active.length === 1 ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => void generate(token)}
                                disabled={busy}
                              >
                                <RefreshCw aria-hidden="true" />
                                Rotate
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setRevoking(token)}
                            >
                              <Trash2 aria-hidden="true" />
                              Revoke
                            </Button>
                          </>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </section>

        <section aria-labelledby={`${ids}-groups`} className="grid gap-3">
          <div className="grid gap-1">
            <h3 id={`${ids}-groups`} className="font-medium text-sm">
              Group roles
            </h3>
            <p className="text-muted-foreground text-xs">
              A member gets the highest role of their mapped groups. Members SCIM added who are in
              no mapped group get {ROLE_LABELS[settings.defaultRole]}, the default role for new SSO
              members. Owners are never changed.
            </p>
          </div>
          {settings.groups.length === 0 ? (
            <EmptyState
              icon={Users}
              headingLevel={4}
              title="No groups yet"
              description="Groups appear here when your identity provider pushes them."
            />
          ) : (
            <Table aria-label="SCIM groups">
              <TableHeader>
                <TableRow>
                  <TableHead>Group</TableHead>
                  <TableHead>Members</TableHead>
                  <TableHead>Role</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {settings.groups.map((group) => (
                  <TableRow key={group.id} data-group-id={group.id}>
                    <TableCell className="font-medium">{group.displayName}</TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {group.memberCount}
                    </TableCell>
                    <TableCell>
                      <Select
                        value={group.role ?? NO_ROLE}
                        onValueChange={(value) => void mapGroup(group, value)}
                        disabled={savingGroup === group.id}
                      >
                        <SelectTrigger
                          className="w-36"
                          aria-label={`Role for ${group.displayName}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_ROLE}>No role</SelectItem>
                          {SCIM_GROUP_ROLES.map((role) => (
                            <SelectItem key={role} value={role}>
                              {ROLE_LABELS[role]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <p className="text-muted-foreground text-xs">
            {settings.provisionedCount === 1
              ? '1 member is managed by SCIM.'
              : `${settings.provisionedCount} members are managed by SCIM.`}
          </p>
        </section>
      </CardContent>

      <TokenDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        busy={busy}
        title={`Revoke ${revoking?.prefix ?? ''}…?`}
        description="Your identity provider gets an error on its next sync and stops provisioning until you give it a new token. This cannot be undone."
        confirm="Revoke token"
        destructive
        onConfirm={() => void revoke()}
      />
    </Card>
  );
}

function TokenDialog({ secret, onClose }: { secret: string | null; onClose: () => void }) {
  const inputId = useId();
  return (
    <Dialog open={secret !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Copy your SCIM token now</DialogTitle>
          <DialogDescription>For security it will not be shown again.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Input
            id={inputId}
            readOnly
            value={secret ?? ''}
            aria-label="SCIM token"
            className="font-mono text-[12.5px]"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Copy token"
            onClick={() => secret && void copyText(secret, 'SCIM token copied')}
          >
            <Copy aria-hidden="true" />
          </Button>
        </div>
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            Anyone with this token can add and remove members of your organisation.
          </AlertDescription>
        </Alert>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button">I’ve stored it</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
