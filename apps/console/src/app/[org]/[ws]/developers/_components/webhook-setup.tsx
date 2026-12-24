'use client';

// The webhook panel of a Stripe or Aircall connection (D-353). The admin can let Weir create the
// webhook through the provider's API, or add it in the provider's dashboard themselves: the panel
// shows the address to send events to, the provider's events to tick, and takes the signing secret
// (Stripe) or token (Aircall) the provider gives. The secret is sent once and never comes back.

import type { StripeWeirEvent } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
} from '@weir/ui';
import { CircleAlert, Copy, Loader2, RefreshCw, Webhook } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import {
  WEBHOOK_SETUP_COPY as COPY,
  isPublicHttps,
  providerEventTypes,
  type WebhookSetup as Setup,
  type WebhookProvider,
  webhookAddress,
  webhookStatusLine,
} from '../../../../../lib/developers/webhook-setup';
import { copyText } from '../../contracts/[id]/copy';
import { TextField } from './integration-form';

export function WebhookSetup({
  provider,
  connectionId,
  connectionName,
  setup,
  hooksBaseUrl,
  events = [],
  disabled,
  creating,
  onCreate,
  onSave,
}: {
  provider: WebhookProvider;
  connectionId: string;
  connectionName: string;
  setup: Setup;
  hooksBaseUrl: string;
  /** Stripe only: the Weir events chosen, to list Stripe's own event names. */
  events?: readonly StripeWeirEvent[];
  disabled: boolean;
  /** Weir is creating its webhook (the button shows a spinner). */
  creating: boolean;
  onCreate: () => void;
  /** Saves the pasted secret; resolves to an error message, or null when saved. */
  onSave: (secret: string) => Promise<string | null>;
}) {
  const id = useId();
  const text = provider === 'Stripe' ? COPY.stripe : COPY.aircall;
  const [open, setOpen] = useState(setup === 'none');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const address = webhookAddress(provider, hooksBaseUrl, connectionId);
  const reachable = isPublicHttps(address);
  const types = providerEventTypes(provider, events);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!secret.trim()) {
      setError(`Paste the ${text.secretLabel.toLowerCase()}.`);
      return;
    }
    setSaving(true);
    const problem = await onSave(secret.trim());
    setSaving(false);
    if (problem) {
      setError(problem);
      return;
    }
    setSecret('');
    setError(undefined);
    setOpen(false);
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="grid gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 gap-0.5">
          <h4 id={`${id}-title`} className="flex items-center gap-1.5 font-medium text-[13px]">
            <Webhook aria-hidden="true" className="size-3.5 text-muted-foreground" />
            {COPY.title}
          </h4>
          <p className="text-[12.5px] text-muted-foreground">
            {webhookStatusLine(provider, setup)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={onCreate}
            aria-label={`${setup === 'weir' ? COPY.letWeirAgain : COPY.letWeir} for ${connectionName}`}
          >
            {creating ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            {setup === 'weir' ? COPY.letWeirAgain : COPY.letWeir}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            aria-expanded={open}
            aria-controls={`${id}-manual`}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? COPY.hide : setup === 'manual' ? 'Replace the secret' : COPY.useOwn}
          </Button>
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-address`}>{COPY.addressLabel}</Label>
        <div className="flex min-w-0 gap-2">
          <Input
            id={`${id}-address`}
            readOnly
            value={address}
            className="min-w-0 font-mono text-[12px]"
            aria-describedby={reachable ? undefined : `${id}-unreachable`}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Copy the webhook address of ${connectionName}`}
            onClick={() => void copyText(address, COPY.copied)}
          >
            <Copy aria-hidden="true" />
            {COPY.copy}
          </Button>
        </div>
        {reachable ? null : (
          <Alert variant="warning" id={`${id}-unreachable`}>
            <CircleAlert aria-hidden="true" />
            <AlertDescription>{COPY.notPublic}</AlertDescription>
          </Alert>
        )}
      </div>

      {open ? (
        <form id={`${id}-manual`} noValidate onSubmit={save} className="grid gap-3">
          <div className="grid gap-1">
            <p className="font-medium text-sm">{COPY.stepsTitle(provider)}</p>
            <ol className="ml-5 grid list-decimal gap-1 text-[12.5px] text-muted-foreground">
              {text.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
          <div className="grid gap-1">
            <p className="font-medium text-sm">{COPY.eventsTitle}</p>
            <ul aria-label={`${provider} events to choose`} className="flex flex-wrap gap-1">
              {types.map((type) => (
                <li
                  key={type}
                  className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[11.5px]"
                >
                  {type}
                </li>
              ))}
            </ul>
          </div>
          <TextField
            formId={id}
            name="secret"
            label={text.secretLabel}
            type="password"
            mono
            value={secret}
            placeholder={text.secretPlaceholder}
            hint={
              setup === 'weir'
                ? `${text.secretHint} ${COPY.replacesWeir(provider)}`
                : text.secretHint
            }
            error={error}
            onChange={(value) => {
              setSecret(value);
              setError(undefined);
            }}
          />
          <div>
            <Button type="submit" size="sm" disabled={disabled || saving}>
              {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {COPY.save}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

/** The connect form's choice: Weir creates the webhook, or the admin adds it in the provider. */
export function WebhookChoice({
  provider,
  formId,
  value,
  disabled,
  weirHint,
  onChange,
}: {
  provider: WebhookProvider;
  formId: string;
  value: 'weir' | 'manual';
  disabled: boolean;
  /** What Weir needs to create it (a permission on the key). */
  weirHint: string;
  onChange: (value: 'weir' | 'manual') => void;
}) {
  const options = [
    { value: 'weir', label: 'Weir creates it', hint: weirHint },
    {
      value: 'manual',
      label: `I’ll add it in ${provider}`,
      hint: `After connecting, Weir shows the address and the events to add in ${provider}. Then paste the ${provider === 'Stripe' ? 'signing secret' : 'token'} it gives you.`,
    },
  ] as const;
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 font-medium text-sm">Webhook</legend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onChange(next === 'manual' ? 'manual' : 'weir')}
        className="gap-2"
      >
        {options.map((option) => {
          const itemId = `${formId}-webhook-${option.value}`;
          return (
            <div key={option.value} className="flex items-start gap-2">
              <RadioGroupItem
                id={itemId}
                value={option.value}
                className="mt-0.5"
                aria-describedby={`${itemId}-hint`}
              />
              <div className="grid gap-0.5">
                <Label htmlFor={itemId} className="font-normal">
                  {option.label}
                </Label>
                <p id={`${itemId}-hint`} className="text-[12.5px] text-muted-foreground">
                  {option.hint}
                </p>
              </div>
            </div>
          );
        })}
      </RadioGroup>
    </fieldset>
  );
}
