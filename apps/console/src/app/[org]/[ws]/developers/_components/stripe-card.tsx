'use client';

// Settings > Integrations, Stripe card (D-350): connect a Stripe account with a restricted key
// (Weir creates its own webhook endpoint there for the chosen events, or the admin adds it in
// Stripe and pastes its signing secret, D-353), Edit (name, events, replace the key), Pause and
// Resume (Weir's endpoint is turned off in Stripe), Disconnect (Weir's endpoint is deleted), and the built-in actions, each a connector contract like HubSpot's (D-243). The key
// is sealed by the vault and only its last four characters come back. Owners and admins only.

import {
  STRIPE_CONNECT_PERMISSION,
  STRIPE_COPY,
  STRIPE_EVENT_LABELS,
  STRIPE_WEIR_EVENTS,
  type StripeActionView,
  type StripeConnectionView,
  type StripeWeirEvent,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Label,
  RiskBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  Switch,
  toast,
} from '@weir/ui';
import { CircleX, CreditCard, Loader2, Pause, Pencil, Play, Plus, Unplug } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import {
  createStripeConnectionAction,
  deleteStripeConnectionAction,
  updateStripeActionAction,
  updateStripeConnectionAction,
} from '../../../../../actions/integrations';
import { Ago } from '../../../../../components/ago';
import { useBrowse, useBrowseEntries } from '../../../../../components/browse/browse';
import { stripeEntry } from '../../../../../lib/developers/browse-entries';
import { splitErrors } from '../../../../../lib/developers/integrations';
import {
  STRIPE_CARD_COPY,
  stripeActionPermissions,
  stripeChanges,
  stripeDisconnectDescription,
  stripeEventLabels,
  stripeModeLabel,
  stripeStatusBadge,
  toggleStripeEvent,
} from '../../../../../lib/developers/stripe';
import { WEBHOOK_SETUP_COPY } from '../../../../../lib/developers/webhook-setup';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import {
  FieldError,
  type FieldErrors,
  FormAlert,
  focusFirstInvalid,
  TextField,
  withoutError,
} from './integration-form';
import { WebhookChoice, WebhookSetup } from './webhook-setup';

const COPY = STRIPE_CARD_COPY;
const WEBHOOK = WEBHOOK_SETUP_COPY.stripe;
const FIELDS = ['name', 'key', 'events'] as const;

type Pending = { kind: 'pause' | 'disconnect'; connection: StripeConnectionView } | null;
type Editing = { mode: 'add' } | { mode: 'edit'; connection: StripeConnectionView } | null;

export function StripeCard({
  params,
  initial,
  hooksBaseUrl,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  initial: StripeConnectionView[];
  hooksBaseUrl: string;
  timeZone: string;
  renderedAt: number;
}) {
  const ids = useId();
  const [connections, setConnections] = useState(initial);
  const [now, setNow] = useState(renderedAt);
  const [editing, setEditing] = useState<Editing>(null);
  const [editCount, setEditCount] = useState(0);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const replace = (next: StripeConnectionView) => {
    setConnections((list) =>
      list.some((c) => c.id === next.id)
        ? list.map((c) => (c.id === next.id ? next : c))
        : [...list, next],
    );
    setNow(Date.now());
  };

  const open = (next: NonNullable<Editing>) => {
    setEditCount((n) => n + 1);
    setEditing(next);
  };

  async function setStatus(connection: StripeConnectionView, status: 'active' | 'paused') {
    setBusy(`status:${connection.id}`);
    const result = await updateStripeConnectionAction(params, connection.id, { status });
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error(status === 'paused' ? 'Could not pause it' : 'Could not resume it', {
        description: result.error,
      });
      return;
    }
    replace(result.value);
    toast.success(`${connection.name} ${status === 'paused' ? 'paused' : 'resumed'}`, {
      description: 'Recorded on the ledger.',
    });
  }

  /** Weir creates its endpoint (again), replacing one the admin added. */
  async function createEndpoint(connection: StripeConnectionView) {
    setBusy(`create-webhook:${connection.id}`);
    const result = await updateStripeConnectionAction(params, connection.id, {
      createEndpoint: true,
    });
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not create the webhook', { description: result.error });
      return;
    }
    replace(result.value);
    toast.success(WEBHOOK.created, { description: 'Recorded on the ledger.' });
  }

  /** Saves the signing secret of an endpoint the admin added in Stripe; an error, or null. */
  async function saveSecret(connection: StripeConnectionView, webhookSecret: string) {
    setBusy(`status:${connection.id}`);
    const result = await updateStripeConnectionAction(params, connection.id, { webhookSecret });
    setBusy(null);
    if (!result.ok) return result.error;
    replace(result.value);
    toast.success(WEBHOOK.saved, { description: WEBHOOK.savedDescription });
    return null;
  }

  async function disconnect(connection: StripeConnectionView) {
    setBusy(`delete:${connection.id}`);
    const result = await deleteStripeConnectionAction(params, connection.id);
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error('Could not disconnect it', { description: result.error });
      return;
    }
    setConnections((list) => list.filter((c) => c.id !== connection.id));
    if (result.value.manualEndpoint) {
      toast.warning(`${connection.name} disconnected`, {
        description: STRIPE_COPY.manualEndpointLeft,
        duration: 20_000,
      });
    } else if (result.value.endpointRemoved) {
      toast.success(`${connection.name} disconnected`, { description: 'Recorded on the ledger.' });
    } else {
      toast.warning(`${connection.name} disconnected`, {
        description: STRIPE_COPY.endpointNotRemoved,
        duration: 20_000,
      });
    }
  }

  useBrowseEntries('stripe', connections.map(stripeEntry));
  const { sourceShown } = useBrowse();
  if (!sourceShown('stripe')) return null;

  return (
    <Card role="region" aria-labelledby={`${ids}-title`}>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2 id={`${ids}-title`}>{COPY.title}</h2>
          </CardTitle>
          <CardDescription>{COPY.description}</CardDescription>
        </div>
        <CardAction>
          <Button type="button" size="sm" onClick={() => open({ mode: 'add' })}>
            <Plus aria-hidden="true" />
            {COPY.add}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-4">
        {connections.length === 0 ? (
          <EmptyState
            icon={CreditCard}
            headingLevel={3}
            title={COPY.empty.title}
            description={COPY.empty.description}
          />
        ) : (
          <ul className="grid divide-y divide-border">
            {connections.map((connection) => {
              const badge = stripeStatusBadge(connection.status);
              const disabled = busy !== null;
              return (
                <li
                  key={connection.id}
                  data-stripe-connection-id={connection.id}
                  aria-labelledby={`${ids}-${connection.id}`}
                  className="grid gap-3 py-4 first:pt-0 last:pb-0"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="grid min-w-0 gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3
                          id={`${ids}-${connection.id}`}
                          className="font-semibold text-[14px] tracking-[-0.01em]"
                        >
                          {connection.name}
                        </h3>
                        <StatusBadge status={badge.status} label={badge.label} />
                        <Badge variant={connection.mode === 'live' ? 'default' : 'outline'}>
                          {stripeModeLabel(connection.mode)}
                        </Badge>
                      </div>
                      <p className="text-[12.5px] text-muted-foreground">
                        Key ending <span className="font-mono">{connection.keyHint}</span>
                        {connection.accountId ? (
                          <>
                            {' '}
                            · <span className="break-all font-mono">{connection.accountId}</span>
                          </>
                        ) : null}{' '}
                        ·{' '}
                        {connection.lastEventAt ? (
                          <Ago
                            iso={connection.lastEventAt}
                            now={now}
                            timeZone={timeZone}
                            prefix="Last event "
                          />
                        ) : (
                          'No events yet'
                        )}
                      </p>
                      <ul
                        aria-label={`Events ${connection.name} publishes`}
                        className="mt-0.5 flex flex-wrap gap-1"
                      >
                        {stripeEventLabels(connection.events).map((label) => (
                          <li key={label}>
                            <Badge variant="outline">{label}</Badge>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() => open({ mode: 'edit', connection })}
                        aria-label={`Edit ${connection.name}`}
                      >
                        <Pencil aria-hidden="true" />
                        Edit
                      </Button>
                      {connection.status === 'paused' ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={disabled}
                          onClick={() => void setStatus(connection, 'active')}
                          aria-label={`Resume ${connection.name}`}
                        >
                          {busy === `status:${connection.id}` ? (
                            <Loader2 aria-hidden="true" className="animate-spin" />
                          ) : (
                            <Play aria-hidden="true" />
                          )}
                          Resume
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={disabled}
                          onClick={() => setPending({ kind: 'pause', connection })}
                          aria-label={`Pause ${connection.name}`}
                        >
                          <Pause aria-hidden="true" />
                          Pause
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() => setPending({ kind: 'disconnect', connection })}
                        aria-label={`Disconnect ${connection.name}`}
                      >
                        <Unplug aria-hidden="true" />
                        Disconnect
                      </Button>
                    </div>
                  </div>
                  {connection.lastError ? (
                    <Alert variant="danger">
                      <CircleX aria-hidden="true" />
                      <AlertDescription>{connection.lastError}</AlertDescription>
                    </Alert>
                  ) : null}
                  <WebhookSetup
                    provider="Stripe"
                    connectionId={connection.id}
                    connectionName={connection.name}
                    setup={connection.webhookSetup}
                    hooksBaseUrl={hooksBaseUrl}
                    events={connection.events}
                    disabled={disabled}
                    creating={busy === `create-webhook:${connection.id}`}
                    onCreate={() => void createEndpoint(connection)}
                    onSave={(secret) => saveSecret(connection, secret)}
                  />
                  <StripeActionsSection
                    params={params}
                    connection={connection}
                    disabled={disabled}
                    onChanged={replace}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>

      {editing ? (
        <StripeConnectionDialog
          key={`${editing.mode === 'edit' ? editing.connection.id : 'add'}:${editCount}`}
          connection={editing.mode === 'edit' ? editing.connection : null}
          onClose={() => setEditing(null)}
          params={params}
          onSaved={(connection) => {
            replace(connection);
            setEditing(null);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={pending?.kind === 'pause'}
        onOpenChange={(next) => !next && setPending(null)}
        busy={busy !== null}
        title={`Pause ${pending?.connection.name ?? ''}?`}
        description={
          pending?.connection.webhookSetup === 'weir'
            ? COPY.pauseDescription
            : COPY.pauseManualDescription
        }
        confirm="Pause"
        onConfirm={() => pending && void setStatus(pending.connection, 'paused')}
      />
      <ConfirmDialog
        open={pending?.kind === 'disconnect'}
        onOpenChange={(next) => !next && setPending(null)}
        busy={busy !== null}
        title={`Disconnect ${pending?.connection.name ?? ''}?`}
        description={pending ? stripeDisconnectDescription(pending.connection) : ''}
        confirm="Disconnect"
        destructive
        onConfirm={() => pending && void disconnect(pending.connection)}
      />
    </Card>
  );
}

/** Connect an account (`connection` null) or edit one: name, events and, when replacing it, the key. */
function StripeConnectionDialog({
  connection,
  onClose,
  params,
  onSaved,
}: {
  connection: StripeConnectionView | null;
  onClose: () => void;
  params: TenantParams;
  onSaved: (connection: StripeConnectionView) => void;
}) {
  const id = useId();
  const formId = `${id}-stripe`;
  const adding = connection === null;
  const [name, setName] = useState(connection?.name ?? 'Stripe');
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(adding);
  const [webhook, setWebhook] = useState<'weir' | 'manual'>('weir');
  const [events, setEvents] = useState<StripeWeirEvent[]>(
    connection ? [...connection.events] : [...STRIPE_WEIR_EVENTS],
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clear = (field: string) => setErrors((current) => withoutError(current, field));
  const eventsId = `${formId}-events`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const local: FieldErrors = {};
    if (name.trim().length < 3) local.name = 'Use at least 3 characters.';
    if (replacing && key.trim().length === 0) local.key = STRIPE_COPY.key;
    if (events.length === 0) local.events = STRIPE_COPY.events;
    setErrors(local);
    if (Object.keys(local).length > 0) {
      focusFirstInvalid(formId);
      return;
    }
    let result: Awaited<ReturnType<typeof createStripeConnectionAction>>;
    if (connection === null) {
      setBusy(true);
      result = await createStripeConnectionAction(params, {
        name: name.trim(),
        key: key.trim(),
        events,
        webhook,
      });
    } else {
      const changes = stripeChanges(connection, { name, events, ...(replacing ? { key } : {}) });
      if (Object.keys(changes).length === 0) {
        toast('No changes to save');
        onClose();
        return;
      }
      setBusy(true);
      result = await updateStripeConnectionAction(params, connection.id, changes);
    }
    setBusy(false);
    if (!result.ok) {
      const split = splitErrors(result, FIELDS);
      setErrors(split.fields);
      setFormError(split.form);
      focusFirstInvalid(formId);
      return;
    }
    onSaved(result.value);
    if (adding) {
      toast.success('Stripe connected', {
        description:
          webhook === 'manual'
            ? 'Now add the webhook in Stripe: the connection shows the address, the events and the steps.'
            : 'Weir created its webhook endpoint in Stripe. Recorded on the ledger.',
      });
    } else {
      toast.success('Stripe connection updated', { description: 'Recorded on the ledger.' });
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{adding ? 'Connect Stripe' : `Edit ${connection.name}`}</DialogTitle>
          <DialogDescription>
            {adding
              ? 'Weir checks the key. The webhook that sends events to Weir is set up separately: Weir can create it with the key, or you add it in Stripe.'
              : 'Rename the connection, change its events or paste a new key for the same account.'}
          </DialogDescription>
        </DialogHeader>
        <form
          id={formId}
          className="grid gap-4"
          onSubmit={(event) => void submit(event)}
          noValidate
        >
          <TextField
            formId={formId}
            name="name"
            label="Name"
            placeholder="Stripe"
            autoFocus={adding}
            value={name}
            error={errors.name}
            onChange={(value) => {
              setName(value);
              clear('name');
            }}
          />
          {adding ? null : (
            <div className="grid gap-2">
              <p className="text-[13px]">
                {stripeModeLabel(connection.mode)} key ending{' '}
                <span className="font-mono">{connection.keyHint}</span>
              </p>
              <div className="flex items-center gap-2">
                <Switch
                  id={`${formId}-replace`}
                  checked={replacing}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    setReplacing(checked);
                    if (!checked) {
                      setKey('');
                      clear('key');
                    }
                  }}
                />
                <Label htmlFor={`${formId}-replace`}>Replace key</Label>
              </div>
            </div>
          )}
          {replacing ? (
            <>
              {adding ? (
                <ol className="grid list-decimal gap-1 pl-5 text-[13px] text-muted-foreground">
                  {COPY.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              ) : null}
              <TextField
                formId={formId}
                name="key"
                label="Restricted key"
                type="password"
                mono
                autoFocus={!adding}
                placeholder="rk_live_…"
                hint={adding ? COPY.keyHint : STRIPE_COPY.keyMode(connection.mode)}
                value={key}
                error={errors.key}
                onChange={(value) => {
                  setKey(value);
                  clear('key');
                }}
              />
            </>
          ) : null}
          {adding ? (
            <WebhookChoice
              provider="Stripe"
              formId={formId}
              value={webhook}
              disabled={busy}
              weirHint={`Weir creates the endpoint with this key, which needs ${STRIPE_CONNECT_PERMISSION}.`}
              onChange={setWebhook}
            />
          ) : null}
          <fieldset
            className="grid gap-2"
            aria-describedby={errors.events ? `${eventsId}-error` : undefined}
          >
            <legend className="mb-1 font-medium text-sm">Events</legend>
            {connection?.webhookSetup === 'manual' ? (
              <p className="text-[12.5px] text-muted-foreground">
                You added this webhook in Stripe: change its events there too.
              </p>
            ) : null}
            {STRIPE_WEIR_EVENTS.map((eventName) => {
              const checkboxId = `${eventsId}-${eventName}`;
              return (
                <div key={eventName} className="flex items-center gap-2">
                  <Checkbox
                    id={checkboxId}
                    checked={events.includes(eventName)}
                    disabled={busy}
                    aria-invalid={errors.events ? true : undefined}
                    onCheckedChange={(checked) => {
                      setEvents((current) =>
                        toggleStripeEvent(current, eventName, checked === true),
                      );
                      clear('events');
                    }}
                  />
                  <Label htmlFor={checkboxId} className="font-normal">
                    {STRIPE_EVENT_LABELS[eventName]}{' '}
                    <span className="font-mono text-[12px] text-muted-foreground">{eventName}</span>
                  </Label>
                </div>
              );
            })}
            <FieldError id={`${eventsId}-error`} message={errors.events} />
          </fieldset>
          <FormAlert message={formError} />
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {adding ? 'Connect' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const RISK_CHOICES = ['suggested', 'low', 'medium', 'high'] as const;
type Risk = 'low' | 'medium' | 'high';
type Change = { enabled?: boolean; riskOverride?: Risk | null; requireApproval?: boolean };
const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** A connection's built-in actions: on or off, risk tier and approval, as HubSpot's (D-243). */
function StripeActionsSection({
  params,
  connection,
  disabled,
  onChanged,
}: {
  params: TenantParams;
  connection: StripeConnectionView;
  disabled: boolean;
  onChanged: (connection: StripeConnectionView) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState<string | null>(null);

  async function change(action: StripeActionView, input: Change, done: string) {
    setBusy(action.name);
    const result = await updateStripeActionAction(params, connection.id, action.name, input);
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not change the action', { description: result.error });
      return;
    }
    onChanged(result.value);
    toast.success(done, { description: 'Recorded on the ledger.' });
  }

  const on = connection.actions.filter((action) => action.enabled).length;
  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-2 rounded-lg border p-3">
      <div className="grid gap-0.5">
        <h4 id={`${id}-title`} className="font-semibold text-[13.5px]">
          {COPY.actions.title}
          <span className="ml-2 font-normal text-[12.5px] text-muted-foreground">
            {on === 0 ? 'None on' : `${on} on`}
          </span>
        </h4>
        <p className="text-[12.5px] text-muted-foreground">{COPY.actions.description}</p>
      </div>
      <ul className="grid divide-y divide-border">
        {connection.actions.map((action) => {
          const name = action.contractName ?? action.title;
          const locked = disabled || busy !== null;
          return (
            <li
              key={action.name}
              data-stripe-action={action.name}
              className="grid gap-2 py-2.5 first:pt-1 last:pb-0 md:grid-cols-[minmax(0,1fr)_auto] md:items-start md:gap-4"
            >
              <div className="grid min-w-0 gap-0.5">
                <span className="font-medium text-[13px]">{action.title}</span>
                {action.contractName ? (
                  <span className="break-all font-mono text-[12px] text-muted-foreground">
                    {action.contractName}
                  </span>
                ) : null}
                <span className="text-[12.5px] text-muted-foreground">{action.description}</span>
                <span className="flex flex-wrap items-center gap-1">
                  <Badge variant="outline">{stripeActionPermissions(action)}</Badge>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex items-center gap-2">
                  <RiskBadge risk={action.risk} />
                  <Select
                    value={action.riskOverride ?? 'suggested'}
                    disabled={locked}
                    onValueChange={(value) =>
                      void change(
                        action,
                        { riskOverride: value === 'suggested' ? null : (value as Risk) },
                        'Risk tier saved',
                      )
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-[170px]"
                      aria-label={`Risk tier of ${name}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RISK_CHOICES.map((choice) => (
                        <SelectItem key={choice} value={choice}>
                          {choice === 'suggested'
                            ? `Suggested (${capitalise(action.suggestedRisk)})`
                            : capitalise(choice)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={action.requireApproval}
                    disabled={locked}
                    aria-label={`Require approval for agents calling ${name}`}
                    onCheckedChange={(checked) =>
                      void change(
                        action,
                        { requireApproval: checked },
                        checked ? 'Approval required' : 'Approval no longer required',
                      )
                    }
                  />
                  <span className="text-[12.5px] text-muted-foreground">
                    {action.requireApproval ? 'Approval required' : 'No approval'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={action.enabled}
                    disabled={locked}
                    aria-label={`Enable ${name}`}
                    onCheckedChange={(checked) =>
                      void change(
                        action,
                        { enabled: checked },
                        `${name} turned ${checked ? 'on' : 'off'}`,
                      )
                    }
                  />
                  <span className="w-6 text-[12.5px] text-muted-foreground">
                    {action.enabled ? 'On' : 'Off'}
                  </span>
                  {busy === action.name ? (
                    <Loader2
                      aria-hidden="true"
                      className="size-4 animate-spin text-muted-foreground"
                    />
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {on > 0 ? (
        <p className="text-[12.5px] text-muted-foreground">{COPY.actions.notGranted}</p>
      ) : null}
    </section>
  );
}
