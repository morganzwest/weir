'use client';

// Developers > API keys (T7.6, FR-110, SEC-04, prototype gov-pages.md §3.1, D-39, D-41, D-86, D-161):
// the workspace's keys, Create key (name, scopes, the D-41 contract allow-list, expiry), the secret
// shown once, and Revoke with a confirmation that states the consequence. Owners and admins only;
// other roles see why the table is not there. The secret lives in this component's state until the
// show-once dialog closes and is never sent anywhere else.

import type { ApiKeyRow, ApiKeysPage } from '@weir/core';
import {
  API_KEY_SCOPE_LABELS,
  API_KEY_SCOPES,
  type ApiKeyExpiryDays,
  type ApiKeyScope,
  DEFAULT_API_KEY_EXPIRY_DAYS,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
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
  RadioGroup,
  RadioGroupItem,
  RiskBadge,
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
import {
  CircleX,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  ShieldAlert,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import {
  createApiKeyAction,
  getApiKeysPageAction,
  revokeApiKeyAction,
} from '../../../../../actions/api-keys';
import { Ago } from '../../../../../components/ago';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { copyText } from '../../contracts/[id]/copy';
import { useReturnFocus } from '../../events/use-return-focus';

const EXPIRY_OPTIONS: { value: string; days: ApiKeyExpiryDays; label: string }[] = [
  { value: '30', days: 30, label: 'In 30 days' },
  { value: '90', days: 90, label: 'In 90 days' },
  { value: '365', days: 365, label: 'In 1 year' },
  { value: 'never', days: null, label: 'Never (not recommended)' },
];

function formatDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

function keyStatus(key: ApiKeyRow, now: number): 'active' | 'revoked' | 'expired' {
  if (key.status === 'revoked') return 'revoked';
  if (key.expiresAt && Date.parse(key.expiresAt) <= now) return 'expired';
  return 'active';
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

export function ApiKeysTab({
  params,
  initial,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  /** Null when the member may not manage keys (Owner and Admin only, SPEC §2.1). */
  initial: ApiKeysPage | null;
  timeZone: string;
  renderedAt: number;
}) {
  const [page, setPage] = useState(initial);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ApiKeyRow | null>(null);
  const [busy, setBusy] = useState(false);
  const now = renderedAt;

  if (!page) {
    return (
      <EmptyState
        icon={ShieldAlert}
        headingLevel={2}
        title="Only owners and admins can manage API keys"
        description="Ask an owner or admin of your organisation to create a key for you."
      />
    );
  }

  async function refresh() {
    const result = await getApiKeysPageAction(params);
    if (result.ok) setPage(result.value);
  }

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    const result = await revokeApiKeyAction(params, revoking.id);
    setBusy(false);
    if (!result.ok) {
      toast.error('Key not revoked', { description: result.error });
      return;
    }
    toast.success('Key revoked', { description: revoking.name });
    setRevoking(null);
    await refresh();
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13.5px] text-muted-foreground">
          Keys authenticate the HTTP API, SDK and MCP server. Each is scoped to this workspace.
        </p>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden="true" />
          Create key
        </Button>
      </div>

      {page.keys.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          headingLevel={2}
          title="No API keys"
          description="Create a key to send events from your systems."
        />
      ) : (
        <Table aria-label="API keys">
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead className="max-sm:hidden">Key</TableHead>
              <TableHead className="max-sm:hidden">Scopes</TableHead>
              <TableHead className="max-sm:hidden">Last used</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {page.keys.map((key) => {
              const status = keyStatus(key, now);
              return (
                <TableRow key={key.id} data-key-id={key.id}>
                  <TableCell className="align-top">
                    <div className="font-medium">{key.name}</div>
                    <div className="whitespace-nowrap font-mono text-[12.5px] text-muted-foreground sm:hidden">
                      {key.prefix}…
                    </div>
                    <div className="text-[12.5px] text-muted-foreground">
                      Created {formatDate(key.createdAt, timeZone)}
                      {key.createdByName ? ` by ${key.createdByName}` : ''}
                      {key.expiresAt && status !== 'revoked'
                        ? ` · ${status === 'expired' ? 'expired' : 'expires'} ${formatDate(key.expiresAt, timeZone)}`
                        : ''}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap align-top font-mono text-[12.5px] max-sm:hidden">
                    {key.prefix}…
                  </TableCell>
                  <TableCell className="align-top max-sm:hidden">
                    <div className="flex max-w-72 flex-wrap gap-1">
                      {key.scopes.map((scope) => (
                        <Badge key={scope} variant="outline" className="font-mono">
                          {scope}
                        </Badge>
                      ))}
                    </div>
                    {key.scopes.includes('contracts:call') ? (
                      <div className="mt-1 text-[12.5px] text-muted-foreground">
                        {key.contractNames === null
                          ? 'Contracts: all active'
                          : `Contracts: ${key.contractNames.join(', ')}`}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap align-top text-muted-foreground max-sm:hidden">
                    {key.lastUsedAt ? (
                      <Ago iso={key.lastUsedAt} now={now} timeZone={timeZone} />
                    ) : (
                      'Never'
                    )}
                  </TableCell>
                  <TableCell className="align-top">
                    <StatusBadge status={status} />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    {key.status === 'active' ? (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Revoke ${key.name}`}
                        onClick={() => setRevoking(key)}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <CreateKeyDialog
        open={creating}
        onOpenChange={setCreating}
        params={params}
        contracts={page.contracts}
        onCreated={(created) => {
          setCreating(false);
          setSecret(created);
          void refresh();
        }}
      />
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        busy={busy}
        title={`Revoke “${revoking?.name ?? ''}”?`}
        description="Requests using this key fail immediately with 401. This cannot be undone."
        confirm="Revoke key"
        destructive
        onConfirm={() => void revoke()}
      />
    </div>
  );
}

function CreateKeyDialog({
  open,
  onOpenChange,
  params,
  contracts,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  contracts: ApiKeysPage['contracts'];
  onCreated: (secret: string) => void;
}) {
  const ids = {
    name: useId(),
    nameError: useId(),
    scopesError: useId(),
    expires: useId(),
    contracts: useId(),
    contractsError: useId(),
  };
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['events:write']);
  const [expiry, setExpiry] = useState(String(DEFAULT_API_KEY_EXPIRY_DAYS));
  const [limit, setLimit] = useState<'all' | 'only'>('all');
  const [chosen, setChosen] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const restoreFocus = useReturnFocus(open);
  const canCall = scopes.includes('contracts:call');

  function reset() {
    setName('');
    setScopes(['events:write']);
    setExpiry(String(DEFAULT_API_KEY_EXPIRY_DAYS));
    setLimit('all');
    setChosen([]);
    setErrors({});
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const local: Record<string, string> = {};
    if (name.trim().length < 3) local.name = 'Name the key so you know where it is used.';
    if (scopes.length === 0) local.scopes = 'Choose at least one scope.';
    if (canCall && limit === 'only' && chosen.length === 0) {
      local.contractNames = 'Choose at least one contract, or allow all active contracts.';
    }
    setErrors(local);
    if (Object.keys(local).length > 0) return;
    setBusy(true);
    const result = await createApiKeyAction(params, {
      name,
      scopes,
      expiresInDays: EXPIRY_OPTIONS.find((option) => option.value === expiry)?.days ?? null,
      contractNames: canCall && limit === 'only' ? chosen : null,
    });
    setBusy(false);
    if (!result.ok) {
      if (result.fields) setErrors(result.fields);
      else toast.error('Key not created', { description: result.error });
      return;
    }
    toast.success('API key created', { description: result.value.key.name });
    reset();
    onCreated(result.value.secret);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[90dvh] overflow-y-auto">
        <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Create API key</DialogTitle>
            <DialogDescription>
              The key acts in this workspace with the scopes you choose.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.name}>Name</Label>
            <Input
              id={ids.name}
              value={name}
              placeholder="e.g. PMS integration"
              autoComplete="off"
              maxLength={100}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? ids.nameError : undefined}
              onChange={(event) => setName(event.target.value)}
            />
            <FieldError id={ids.nameError} message={errors.name} />
          </div>

          <fieldset
            className="flex flex-col gap-2"
            aria-describedby={errors.scopes ? ids.scopesError : undefined}
          >
            <legend className="mb-1 font-medium text-sm">Scopes</legend>
            {API_KEY_SCOPES.map((scope) => {
              const id = `${ids.name}-${scope}`;
              return (
                <div key={scope} className="flex items-center gap-2">
                  <Checkbox
                    id={id}
                    checked={scopes.includes(scope)}
                    onCheckedChange={(checked) =>
                      setScopes((current) =>
                        checked === true
                          ? API_KEY_SCOPES.filter((s) => s === scope || current.includes(s))
                          : current.filter((s) => s !== scope),
                      )
                    }
                  />
                  <Label htmlFor={id} className="font-normal">
                    <code className="font-mono text-[12.5px]">{scope}</code>
                    <span className="text-muted-foreground">{API_KEY_SCOPE_LABELS[scope]}</span>
                  </Label>
                </div>
              );
            })}
            <FieldError id={ids.scopesError} message={errors.scopes} />
          </fieldset>

          {canCall ? (
            <fieldset
              className="flex flex-col gap-2"
              aria-describedby={errors.contractNames ? ids.contractsError : undefined}
            >
              <legend className="mb-1 font-medium text-sm">Contracts this key can call</legend>
              <RadioGroup
                value={limit}
                onValueChange={(value) => setLimit(value === 'only' ? 'only' : 'all')}
                aria-label="Contracts this key can call"
              >
                <div className="flex items-center gap-2">
                  <RadioGroupItem value="all" id={`${ids.contracts}-all`} />
                  <Label htmlFor={`${ids.contracts}-all`} className="font-normal">
                    All active contracts
                  </Label>
                </div>
                <div className="flex items-center gap-2">
                  <RadioGroupItem value="only" id={`${ids.contracts}-only`} />
                  <Label htmlFor={`${ids.contracts}-only`} className="font-normal">
                    Only these
                  </Label>
                </div>
              </RadioGroup>
              {limit === 'only' ? (
                contracts.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">
                    This workspace has no active contracts yet.
                  </p>
                ) : (
                  <ul
                    aria-label="Contracts"
                    className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-md border p-2"
                  >
                    {contracts.map((contract) => {
                      const id = `${ids.contracts}-${contract.name}`;
                      return (
                        <li key={contract.name} className="flex items-center gap-2">
                          <Checkbox
                            id={id}
                            checked={chosen.includes(contract.name)}
                            onCheckedChange={(checked) =>
                              setChosen((current) =>
                                checked === true
                                  ? [...current, contract.name]
                                  : current.filter((n) => n !== contract.name),
                              )
                            }
                          />
                          <Label htmlFor={id} className="min-w-0 flex-1 font-normal">
                            <code className="truncate font-mono text-[12.5px]">
                              {contract.name}
                            </code>
                          </Label>
                          <RiskBadge risk={contract.risk} />
                        </li>
                      );
                    })}
                  </ul>
                )
              ) : null}
              <FieldError id={ids.contractsError} message={errors.contractNames} />
            </fieldset>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.expires}>Expires</Label>
            <Select value={expiry} onValueChange={setExpiry}>
              <SelectTrigger id={ids.expires} className="w-full">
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
            {expiry === 'never' ? (
              <p className="flex items-start gap-1.5 text-[13px] text-warning">
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
                <span>A key that never expires stays valid until someone revokes it.</span>
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy} aria-disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Create key
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SecretDialog({ secret, onClose }: { secret: string | null; onClose: () => void }) {
  const inputId = useId();
  return (
    <Dialog open={secret !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Copy your key now</DialogTitle>
          <DialogDescription>For security it will not be shown again.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Input
            id={inputId}
            readOnly
            value={secret ?? ''}
            aria-label="API key"
            className="font-mono text-[12.5px]"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Copy key"
            onClick={() => secret && void copyText(secret, 'API key copied')}
          >
            <Copy aria-hidden="true" />
          </Button>
        </div>
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            Store it in your secrets manager. Anyone with it can act with these scopes.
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
