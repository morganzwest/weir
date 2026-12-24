'use client';

// Settings > Model providers (T3.3, SPEC FR-48, FR-121, prototype gov-pages.md §4.4, D-117): one
// card per provider with status, key hint, routing and the agents using it; Connect and Rotate key
// test the key before saving; Disconnect confirms and names the agents it pauses; the fallback
// model. Members without `providers:manage` see the cards without buttons. The key is only ever in
// the password field and the action call; nothing echoes it back.

import {
  type ModelProvidersView,
  PROVIDER_COPY,
  PROVIDER_KEY_LIMITS,
  PROVIDER_LABELS,
  PROVIDER_ROUTING_LABELS,
  PROVIDER_ROUTINGS,
  type ProviderId,
  type ProviderRouting,
  type ProviderSummary,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  toast,
} from '@weir/ui';
import { CircleX, Cpu, KeyRound, Loader2, Unplug } from 'lucide-react';
import { type FormEvent, useId, useRef, useState } from 'react';
import {
  connectProviderAction,
  disconnectProviderAction,
  rotateProviderKeyAction,
  setProviderFallbackAction,
} from '../../../../../actions/providers';
import type { TenantParams } from '../../../../../server/tenant-context';
import { useReturnFocus } from '../../events/use-return-focus';

const NO_FALLBACK = 'none';

function pluralise(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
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

export function ModelProvidersTab({
  params,
  initial,
  canManage,
}: {
  params: TenantParams;
  initial: ModelProvidersView;
  canManage: boolean;
}) {
  const [view, setView] = useState(initial);
  const [keyDialog, setKeyDialog] = useState<ProviderSummary | null>(null);
  const [disconnecting, setDisconnecting] = useState<ProviderSummary | null>(null);

  function replace(next: ProviderSummary) {
    setView((current) => ({
      ...current,
      providers: current.providers.map((p) => (p.provider === next.provider ? next : p)),
    }));
  }

  return (
    <div>
      <p className="mb-4 text-[13.5px] text-muted-foreground">
        Bring your own keys. Agents choose a provider and model individually; contracts are
        translated to each provider’s tool format by adapters.
      </p>
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Model providers">
        {view.providers.map((p) => (
          <li key={p.provider} className="flex">
            <ProviderCard
              provider={p}
              canManage={canManage}
              onKey={() => setKeyDialog(p)}
              onDisconnect={() => setDisconnecting(p)}
            />
          </li>
        ))}
      </ul>
      <FallbackCard
        params={params}
        view={view}
        canManage={canManage}
        onSaved={(fallback) => setView((current) => ({ ...current, fallback }))}
      />
      {keyDialog ? (
        <KeyDialog
          key={keyDialog.provider}
          params={params}
          provider={keyDialog}
          onClose={() => setKeyDialog(null)}
          onSaved={(next) => {
            replace(next);
            setKeyDialog(null);
          }}
        />
      ) : null}
      {disconnecting ? (
        <DisconnectDialog
          params={params}
          provider={disconnecting}
          onClose={() => setDisconnecting(null)}
          onDone={(fallbackCleared) => {
            const id = disconnecting.provider;
            setView((current) => ({
              providers: current.providers.map((p) =>
                p.provider === id
                  ? {
                      ...p,
                      status: 'disconnected',
                      keyHint: null,
                      routing: null,
                      connectedAt: null,
                    }
                  : p,
              ),
              fallback: fallbackCleared ? null : current.fallback,
            }));
            setDisconnecting(null);
          }}
        />
      ) : null}
    </div>
  );
}

function ProviderCard({
  provider: p,
  canManage,
  onKey,
  onDisconnect,
}: {
  provider: ProviderSummary;
  canManage: boolean;
  onKey: () => void;
  onDisconnect: () => void;
}) {
  const connected = p.status === 'connected';
  const titleId = useId();
  return (
    <Card className="w-full gap-4" aria-labelledby={titleId} data-provider={p.provider}>
      <CardHeader className="flex flex-row flex-nowrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="flex size-9 flex-none items-center justify-center rounded-full bg-muted">
            <Cpu aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <CardTitle id={titleId}>{p.label}</CardTitle>
            <CardDescription className="break-words">{p.models.join(', ')}</CardDescription>
          </div>
        </div>
        <StatusBadge status={p.status} className="flex-none" />
      </CardHeader>
      <CardContent className="grow text-[13px]">
        {connected ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <dt className="text-muted-foreground">Key</dt>
            <dd className="font-mono text-xs">{p.keyHint}</dd>
            <dt className="text-muted-foreground">Routing</dt>
            <dd>{p.routing ? PROVIDER_ROUTING_LABELS[p.routing] : ''}</dd>
            {p.endpoint ? (
              <>
                <dt className="text-muted-foreground">Endpoint</dt>
                <dd className="break-all font-mono text-xs">{new URL(p.endpoint).host}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Used by</dt>
            <dd>{p.usedBy.length ? p.usedBy.map((a) => a.name).join(', ') : 'No agents'}</dd>
          </dl>
        ) : (
          <p className="text-muted-foreground">Not connected. Agents cannot select its models.</p>
        )}
      </CardContent>
      {canManage ? (
        <CardFooter className="justify-end gap-2">
          {connected ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={onDisconnect}
                aria-label={`Disconnect ${p.label}`}
              >
                Disconnect
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={onKey}
                aria-label={`Rotate key for ${p.label}`}
              >
                Rotate key
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={onKey} aria-label={`Connect ${p.label}`}>
              Connect
            </Button>
          )}
        </CardFooter>
      ) : null}
    </Card>
  );
}

type KeyField = 'apiKey' | 'endpoint' | 'form';

function KeyDialog({
  params,
  provider: p,
  onClose,
  onSaved,
}: {
  params: TenantParams;
  provider: ProviderSummary;
  onClose: () => void;
  onSaved: (next: ProviderSummary) => void;
}) {
  const rotating = p.status === 'connected';
  const needsEndpoint = p.provider === 'azure' && !rotating;
  const [routing, setRouting] = useState<ProviderRouting>(p.routing ?? 'eu');
  const [busy, setBusy] = useState(false);
  const restoreFocus = useReturnFocus(true);
  const [errors, setErrors] = useState<Partial<Record<KeyField, string>>>({});
  const keyRef = useRef<HTMLInputElement>(null);
  const endpointRef = useRef<HTMLInputElement>(null);
  const ids = {
    key: useId(),
    keyErr: useId(),
    endpoint: useId(),
    endpointErr: useId(),
    routing: useId(),
    status: useId(),
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const apiKey = String(form.get('apiKey') ?? '').trim();
    const endpoint = needsEndpoint ? String(form.get('endpoint') ?? '').trim() : '';
    const local: Partial<Record<KeyField, string>> = {};
    if (apiKey.length < PROVIDER_KEY_LIMITS.min) local.apiKey = PROVIDER_COPY.keyTooShort;
    if (needsEndpoint && !endpoint) local.endpoint = PROVIDER_COPY.endpointRequired;
    if (local.apiKey || local.endpoint) {
      setErrors(local);
      (local.apiKey ? keyRef : endpointRef).current?.focus();
      return;
    }
    setErrors({});
    setBusy(true);
    const input = {
      provider: p.provider,
      apiKey,
      routing,
      ...(needsEndpoint ? { endpoint } : {}),
    };
    const result = rotating
      ? await rotateProviderKeyAction(params, input)
      : await connectProviderAction(params, input);
    setBusy(false);
    if (result.ok) {
      toast.success(rotating ? `${p.label} key rotated` : `${p.label} connected`, {
        description: rotating
          ? 'Agents use the new key from their next call.'
          : 'Models are now available to agents.',
      });
      onSaved(result.value);
      return;
    }
    const next: Partial<Record<KeyField, string>> = {};
    if (result.code === 'invalid' && result.fields) {
      if (result.fields.apiKey) next.apiKey = result.fields.apiKey;
      if (result.fields.endpoint) next.endpoint = result.fields.endpoint;
    }
    if (!next.apiKey && !next.endpoint) {
      if (result.code === 'provider') next.apiKey = result.error;
      else next.form = result.error;
    }
    setErrors(next);
    (next.endpoint && !next.apiKey ? endpointRef : keyRef).current?.focus();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>{rotating ? `Rotate key for ${p.label}` : `Connect ${p.label}`}</DialogTitle>
          <DialogDescription>
            The key is encrypted with your tenant key and never shown again.
          </DialogDescription>
        </DialogHeader>
        <form id="provider-key" className="grid gap-4" onSubmit={(e) => void submit(e)} noValidate>
          <div className="grid gap-1.5">
            <Label htmlFor={ids.key}>API key</Label>
            <Input
              ref={keyRef}
              id={ids.key}
              name="apiKey"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste key"
              className="font-mono"
              maxLength={PROVIDER_KEY_LIMITS.max + 64}
              aria-invalid={errors.apiKey ? true : undefined}
              aria-describedby={errors.apiKey ? ids.keyErr : undefined}
              disabled={busy}
              autoFocus
            />
            <FieldError id={ids.keyErr} message={errors.apiKey} />
          </div>
          {needsEndpoint ? (
            <div className="grid gap-1.5">
              <Label htmlFor={ids.endpoint}>Endpoint</Label>
              <Input
                ref={endpointRef}
                id={ids.endpoint}
                name="endpoint"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://your-resource.openai.azure.com"
                className="font-mono"
                aria-invalid={errors.endpoint ? true : undefined}
                aria-describedby={errors.endpoint ? ids.endpointErr : undefined}
                disabled={busy}
              />
              <FieldError id={ids.endpointErr} message={errors.endpoint} />
            </div>
          ) : null}
          <div className="grid gap-1.5">
            <Label htmlFor={ids.routing}>Data routing</Label>
            <Select
              value={routing}
              onValueChange={(value) => setRouting(value as ProviderRouting)}
              disabled={busy}
            >
              <SelectTrigger id={ids.routing} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROVIDER_ROUTINGS.map((r) => (
                  <SelectItem key={r} value={r}>
                    {PROVIDER_ROUTING_LABELS[r]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div id={ids.status} aria-live="polite" className="min-h-5 text-[13px]">
            {busy ? (
              <p className="flex items-center gap-1.5 text-muted-foreground">
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                Testing a minimal request…
              </p>
            ) : (
              <FieldError id={`${ids.status}-form`} message={errors.form} />
            )}
          </div>
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" form="provider-key" disabled={busy} aria-disabled={busy}>
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <KeyRound aria-hidden="true" />
            )}
            Test and save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DisconnectDialog({
  params,
  provider: p,
  onClose,
  onDone,
}: {
  params: TenantParams;
  provider: ProviderSummary;
  onClose: () => void;
  onDone: (fallbackCleared: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const restoreFocus = useReturnFocus(true);
  const used = p.usedBy;

  async function confirm() {
    setBusy(true);
    const result = await disconnectProviderAction(params, p.provider);
    setBusy(false);
    if (result.ok) {
      const paused = result.value.agentsPaused.length;
      toast.success(`${p.label} disconnected`, {
        ...(paused ? { description: `${pluralise(paused, 'agent')} paused.` } : {}),
      });
      onDone(result.value.fallbackCleared);
    } else {
      toast.error(`Could not disconnect ${p.label}`, { description: result.error });
      onClose();
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>Disconnect {p.label}?</DialogTitle>
          <DialogDescription>
            {used.length ? (
              <>
                <strong className="font-semibold text-foreground">
                  {pluralise(used.length, 'agent')} use it:
                </strong>{' '}
                {used.map((a) => a.name).join(', ')}. Their steps will fail validation and turns
                will stop until you move them to another provider.
              </>
            ) : (
              'No agents use it.'
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void confirm()}
            disabled={busy}
            aria-disabled={busy}
          >
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Unplug aria-hidden="true" />
            )}
            Disconnect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const fallbackValue = (fallback: ModelProvidersView['fallback']) =>
  fallback ? `${fallback.provider}|${fallback.model}` : NO_FALLBACK;

function FallbackCard({
  params,
  view,
  canManage,
  onSaved,
}: {
  params: TenantParams;
  view: ModelProvidersView;
  canManage: boolean;
  onSaved: (fallback: ModelProvidersView['fallback']) => void;
}) {
  const id = useId();
  const hintId = useId();
  const [busy, setBusy] = useState(false);
  const connected = view.providers.filter((p) => p.status === 'connected');

  async function change(value: string) {
    if (value === fallbackValue(view.fallback)) return;
    const [provider, model] =
      value === NO_FALLBACK ? [null, null] : (value.split('|') as [ProviderId, string]);
    setBusy(true);
    const result = await setProviderFallbackAction(params, { provider, model });
    setBusy(false);
    if (result.ok) {
      onSaved(result.value);
      toast.success('Fallback saved', {
        description: provider
          ? `Routed to ${PROVIDER_LABELS[provider]} on outage.`
          : 'Steps retry then fail.',
      });
    } else {
      toast.error('Could not save the fallback', {
        description: result.fields?.provider ?? result.fields?.model ?? result.error,
      });
    }
  }

  return (
    <Card className="mt-4 max-w-[560px]">
      <CardContent className="grid gap-1.5">
        <Label htmlFor={id}>Fallback when a provider is unavailable</Label>
        <Select
          value={fallbackValue(view.fallback)}
          onValueChange={(value) => void change(value)}
          disabled={!canManage || busy}
        >
          <SelectTrigger id={id} className="w-full" aria-describedby={hintId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_FALLBACK}>No fallback: retry, then fail the step</SelectItem>
            {connected.map((p) => (
              <SelectGroup key={p.provider}>
                <SelectLabel>Route to {p.label}</SelectLabel>
                {p.models.map((model) => (
                  <SelectItem key={model} value={`${p.provider}|${model}`}>
                    {p.label}: {model}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
        <p id={hintId} className="text-[13px] text-muted-foreground">
          The step is re-run on the fallback model and the switch is written to the ledger.
        </p>
      </CardContent>
    </Card>
  );
}
