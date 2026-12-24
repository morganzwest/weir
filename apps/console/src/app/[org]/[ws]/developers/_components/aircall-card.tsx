'use client';

// Settings > Integrations, Aircall card (D-351): Aircall companies whose calls start flows.
// Connect (name, API ID and token, events, who makes the webhook), Edit (name, events, replace the
// credentials), Pause and Resume, the webhook panel (Weir creates it, or the admin adds it in
// Aircall and pastes its token, D-353), and Remove; each connection's actions (comment, tag,
// contact, insight card) become connector contracts when turned on (D-243 shape). The API token is
// a secret: it is sealed by the vault and never comes back. Owners and admins only.

import {
  AIRCALL_COPY,
  AIRCALL_EVENTS,
  type AircallActionView,
  type AircallConnectionView,
  type AircallEventName,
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
import { CircleX, Loader2, Pause, Pencil, Phone, Play, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import {
  createAircallConnectionAction,
  deleteAircallConnectionAction,
  updateAircallActionAction,
  updateAircallConnectionAction,
} from '../../../../../actions/aircall';
import { Ago } from '../../../../../components/ago';
import { useBrowse, useBrowseEntries } from '../../../../../components/browse/browse';
import {
  AIRCALL_CARD_COPY,
  AIRCALL_EVENT_LABELS,
  aircallChanges,
  aircallEventLabels,
  aircallStatusBadge,
  toggleAircallEvent,
} from '../../../../../lib/developers/aircall';
import { aircallEntry } from '../../../../../lib/developers/browse-entries';
import { splitErrors } from '../../../../../lib/developers/integrations';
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

const COPY = AIRCALL_CARD_COPY;
const WEBHOOK = WEBHOOK_SETUP_COPY.aircall;
const FIELDS = ['name', 'apiId', 'apiToken', 'triggers'] as const;
const RISK_CHOICES = ['default', 'low', 'medium', 'high'] as const;
type Risk = 'low' | 'medium' | 'high';

type Pending = { kind: 'pause' | 'remove'; connection: AircallConnectionView } | null;
type Editing = { mode: 'add' } | { mode: 'edit'; connection: AircallConnectionView } | null;

export function AircallCard({
  params,
  initial,
  hooksBaseUrl,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  initial: AircallConnectionView[];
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

  const replace = (next: AircallConnectionView) => {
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

  async function update(
    connection: AircallConnectionView,
    input: { status?: 'active' | 'paused'; resetWebhook?: true },
    done: string,
    failed: string,
  ) {
    setBusy(input.resetWebhook ? `create-webhook:${connection.id}` : `update:${connection.id}`);
    const result = await updateAircallConnectionAction(params, connection.id, input);
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error(failed, { description: result.error });
      return;
    }
    replace(result.value);
    toast.success(done, {
      description:
        input.resetWebhook && result.value.lastError
          ? result.value.lastError
          : 'Recorded on the ledger.',
    });
  }

  /** Saves the token of a webhook the admin added in Aircall; an error message, or null. */
  async function saveToken(connection: AircallConnectionView, token: string) {
    setBusy(`update:${connection.id}`);
    const result = await updateAircallConnectionAction(params, connection.id, {
      webhookToken: token,
    });
    setBusy(null);
    if (!result.ok) return result.error;
    replace(result.value);
    toast.success(WEBHOOK.saved, { description: WEBHOOK.savedDescription });
    return null;
  }

  async function remove(connection: AircallConnectionView) {
    setBusy(`delete:${connection.id}`);
    const result = await deleteAircallConnectionAction(params, connection.id);
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error('Could not remove it', { description: result.error });
      return;
    }
    setConnections((list) => list.filter((c) => c.id !== connection.id));
    toast.success(`${connection.name} removed`, {
      description: result.value.manualWebhook
        ? AIRCALL_COPY.manualWebhookLeft
        : result.value.webhookDeleted
          ? 'Recorded on the ledger.'
          : 'Recorded on the ledger. Weir could not delete its webhook in Aircall: remove it in Aircall.',
    });
  }

  useBrowseEntries('aircall', connections.map(aircallEntry));
  const { sourceShown } = useBrowse();
  if (!sourceShown('aircall')) return null;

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
            {COPY.connect}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-4">
        {connections.length === 0 ? (
          <EmptyState
            icon={Phone}
            headingLevel={3}
            title={COPY.empty.title}
            description={COPY.empty.description}
          />
        ) : (
          <ul className="grid divide-y divide-border">
            {connections.map((connection) => {
              const badge = aircallStatusBadge(connection);
              const disabled = busy !== null;
              return (
                <li
                  key={connection.id}
                  data-aircall-connection-id={connection.id}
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
                      </div>
                      <p className="text-[12.5px] text-muted-foreground">
                        {connection.companyName ? `${connection.companyName} · ` : ''}
                        {connection.lastWebhookAt ? (
                          <Ago
                            iso={connection.lastWebhookAt}
                            now={now}
                            timeZone={timeZone}
                            prefix="Last event "
                          />
                        ) : (
                          'No events yet'
                        )}
                      </p>
                      <ul
                        aria-label={`Events ${connection.name} starts flows from`}
                        className="mt-0.5 flex flex-wrap gap-1"
                      >
                        {aircallEventLabels(connection.triggers).map((label) => (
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
                      {connection.status === 'active' ? (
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
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={disabled}
                          onClick={() =>
                            void update(
                              connection,
                              { status: 'active' },
                              `${connection.name} resumed`,
                              'Could not resume it',
                            )
                          }
                          aria-label={`Resume ${connection.name}`}
                        >
                          <Play aria-hidden="true" />
                          Resume
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() => setPending({ kind: 'remove', connection })}
                        aria-label={`Remove ${connection.name}`}
                      >
                        <Trash2 aria-hidden="true" />
                        Remove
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
                    provider="Aircall"
                    connectionId={connection.id}
                    connectionName={connection.name}
                    setup={connection.webhookSetup}
                    hooksBaseUrl={hooksBaseUrl}
                    disabled={disabled}
                    creating={busy === `create-webhook:${connection.id}`}
                    onCreate={() =>
                      void update(
                        connection,
                        { resetWebhook: true },
                        WEBHOOK.created,
                        'Could not set up the webhook',
                      )
                    }
                    onSave={(token) => saveToken(connection, token)}
                  />
                  <AircallActionsSection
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
        <AircallConnectionDialog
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
        description={COPY.pauseDescription}
        confirm="Pause"
        onConfirm={() =>
          pending &&
          void update(
            pending.connection,
            { status: 'paused' },
            `${pending.connection.name} paused`,
            'Could not pause it',
          )
        }
      />
      <ConfirmDialog
        open={pending?.kind === 'remove'}
        onOpenChange={(next) => !next && setPending(null)}
        busy={busy !== null}
        title={`Remove ${pending?.connection.name ?? ''}?`}
        description={COPY.removeDescription}
        confirm="Remove connection"
        destructive
        onConfirm={() => pending && void remove(pending.connection)}
      />
    </Card>
  );
}

/** A connection's actions: on or off, risk tier and approval (D-170), as for HubSpot (D-243). */
function AircallActionsSection({
  params,
  connection,
  disabled,
  onChanged,
}: {
  params: TenantParams;
  connection: AircallConnectionView;
  disabled: boolean;
  onChanged: (connection: AircallConnectionView) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState<string | null>(null);

  async function change(
    action: AircallActionView,
    input: { enabled?: boolean; riskOverride?: Risk | null; requireApproval?: boolean },
    done: string,
  ) {
    setBusy(action.action);
    const result = await updateAircallActionAction(params, connection.id, action.action, input);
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
              key={action.action}
              data-aircall-action={action.action}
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
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex items-center gap-2">
                  <RiskBadge risk={action.risk} />
                  <Select
                    value={action.riskOverride ?? 'default'}
                    disabled={locked}
                    onValueChange={(value) =>
                      void change(
                        action,
                        { riskOverride: value === 'default' ? null : (value as Risk) },
                        'Risk tier saved',
                      )
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-[150px]"
                      aria-label={`Risk tier of ${name}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RISK_CHOICES.map((choice) => (
                        <SelectItem key={choice} value={choice}>
                          {choice === 'default'
                            ? 'Suggested'
                            : choice.charAt(0).toUpperCase() + choice.slice(1)}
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
                  {busy === action.action ? (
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
      <p className="text-[12.5px] text-muted-foreground">{COPY.actions.retry}</p>
      {on > 0 ? (
        <p className="text-[12.5px] text-muted-foreground">{COPY.actions.notGranted}</p>
      ) : null}
    </section>
  );
}

/** Connect a company (`connection` null) or edit one: name, events and, when replacing, the key. */
function AircallConnectionDialog({
  connection,
  onClose,
  params,
  onSaved,
}: {
  connection: AircallConnectionView | null;
  onClose: () => void;
  params: TenantParams;
  onSaved: (connection: AircallConnectionView) => void;
}) {
  const id = useId();
  const formId = `${id}-aircall`;
  const adding = connection === null;
  const [name, setName] = useState(connection?.name ?? '');
  const [apiId, setApiId] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [replacing, setReplacing] = useState(adding);
  const [webhook, setWebhook] = useState<'weir' | 'manual'>('weir');
  const [triggers, setTriggers] = useState<AircallEventName[]>(
    connection ? [...connection.triggers] : [...AIRCALL_EVENTS],
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clear = (field: string) => setErrors((current) => withoutError(current, field));
  const triggersId = `${formId}-triggers`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const local: FieldErrors = {};
    if (name.trim().length < 3) local.name = 'Use at least 3 characters.';
    if (replacing && apiId.trim() === '') local.apiId = 'Enter the API ID.';
    if (replacing && apiToken.trim() === '') local.apiToken = 'Enter the API token.';
    if (triggers.length === 0)
      local.triggers = 'Choose at least one event, or pause the connection.';
    setErrors(local);
    if (Object.keys(local).length > 0) {
      focusFirstInvalid(formId);
      return;
    }
    let result: Awaited<ReturnType<typeof createAircallConnectionAction>>;
    if (connection === null) {
      setBusy(true);
      result = await createAircallConnectionAction(params, {
        name: name.trim(),
        apiId: apiId.trim(),
        apiToken: apiToken.trim(),
        triggers,
        webhook,
      });
    } else {
      const changes = aircallChanges(connection, {
        name,
        triggers,
        ...(replacing ? { apiId, apiToken } : {}),
      });
      if (Object.keys(changes).length === 0) {
        toast('No changes to save');
        onClose();
        return;
      }
      setBusy(true);
      result = await updateAircallConnectionAction(params, connection.id, changes);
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
      toast.success('Aircall connected', {
        description:
          webhook === 'manual'
            ? 'Now add the webhook in Aircall: the connection shows the address and the steps.'
            : result.value.webhook
              ? 'Weir created its webhook in Aircall. Calls start flows from now on.'
              : (result.value.lastError ?? 'Connected without a webhook.'),
      });
    } else {
      toast.success('Aircall connection updated', { description: 'Recorded on the ledger.' });
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{adding ? 'Connect Aircall' : `Edit ${connection.name}`}</DialogTitle>
          <DialogDescription>
            {adding
              ? 'Weir checks the API key with Aircall. The webhook that sends calls to Weir is set up separately: Weir can create it, or you add it in Aircall.'
              : 'Rename the connection, change its events or replace the API key.'}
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
            placeholder="Reservations line"
            autoFocus={adding}
            value={name}
            error={errors.name}
            onChange={(value) => {
              setName(value);
              clear('name');
            }}
          />
          {adding ? null : (
            <div className="flex items-center gap-2">
              <Switch
                id={`${formId}-replace`}
                checked={replacing}
                disabled={busy}
                onCheckedChange={(checked) => {
                  setReplacing(checked);
                  if (!checked) {
                    setApiId('');
                    setApiToken('');
                    clear('apiId');
                    clear('apiToken');
                  }
                }}
              />
              <Label htmlFor={`${formId}-replace`}>Replace API key</Label>
            </div>
          )}
          {replacing ? (
            <>
              <ol className="grid list-decimal gap-1 pl-5 text-[13px] text-muted-foreground">
                {COPY.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              <TextField
                formId={formId}
                name="apiId"
                label="API ID"
                mono
                autoFocus={!adding}
                value={apiId}
                error={errors.apiId}
                onChange={(value) => {
                  setApiId(value);
                  clear('apiId');
                }}
              />
              <TextField
                formId={formId}
                name="apiToken"
                label="API token"
                type="password"
                mono
                hint={COPY.tokenHint}
                value={apiToken}
                error={errors.apiToken}
                onChange={(value) => {
                  setApiToken(value);
                  clear('apiToken');
                }}
              />
            </>
          ) : null}
          {adding ? (
            <WebhookChoice
              provider="Aircall"
              formId={formId}
              value={webhook}
              disabled={busy}
              weirHint="Weir creates the webhook through the API with this key."
              onChange={setWebhook}
            />
          ) : null}
          <fieldset
            className="grid gap-2"
            aria-describedby={errors.triggers ? `${triggersId}-error` : undefined}
          >
            <legend className="mb-1 font-medium text-sm">Events that start flows</legend>
            {AIRCALL_EVENTS.map((event) => {
              const checkboxId = `${triggersId}-${event}`;
              return (
                <div key={event} className="flex items-center gap-2">
                  <Checkbox
                    id={checkboxId}
                    checked={triggers.includes(event)}
                    disabled={busy}
                    aria-invalid={errors.triggers ? true : undefined}
                    onCheckedChange={(checked) => {
                      setTriggers((current) =>
                        toggleAircallEvent(current, event, checked === true),
                      );
                      clear('triggers');
                    }}
                  />
                  <Label htmlFor={checkboxId} className="font-normal">
                    {AIRCALL_EVENT_LABELS[event]}
                    <span className="ml-2 font-mono text-[12px] text-muted-foreground">
                      {event}
                    </span>
                  </Label>
                </div>
              );
            })}
            <FieldError id={`${triggersId}-error`} message={errors.triggers} />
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
