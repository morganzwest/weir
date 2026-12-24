'use client';

// "Send an event" (T1.8, FR-20, FR-21, prototype main-pages.md §2, D-07): name with a datalist of
// the workspace's known names and a live hint of what listens to it, JSON payload with "Insert sample", optional idempotency key. Sent
// as the signed-in person only (D-07: no "Send as"). The dialog validates with the same schema
// as the server action and focuses the first invalid field.

import { useQuery } from '@tanstack/react-query';
import type { SentEvent } from '@weir/core';
import { sendEventFormSchema } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from '@weir/ui';
import { CircleX, Loader2, Send, WandSparkles } from 'lucide-react';
import { type FormEvent, useId, useRef, useState } from 'react';
import { eventListenersAction, sendEventAction } from '../../../../actions/events';
import { listenerHint } from '../../../../lib/events/listener-hint';
import { defaultEventName, samplePayloadText } from '../../../../lib/events/samples';
import type { TenantParams } from '../../../../server/tenant-context';
import { useReturnFocus } from './use-return-focus';

type Field = 'name' | 'payload' | 'idempotencyKey';
type Errors = Partial<Record<Field, string>>;

/** Gateway field paths that belong to a dialog field. */
function fieldFor(path: string): Field | null {
  if (path === 'name' || path === 'payload' || path === 'idempotencyKey') return path;
  if (path === 'data' || path.startsWith('data.') || path.startsWith('data[')) return 'payload';
  return null;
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

export function SendEventDialog({
  open,
  onOpenChange,
  params,
  knownNames,
  initialName,
  initialPayload,
  onSent,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  knownNames: readonly string[];
  /** Prefills the name, for example "Call contract" on a contract page (T3.2). */
  initialName?: string | undefined;
  /** Prefills the payload JSON; defaults to the name's sample. */
  initialPayload?: string | undefined;
  onSent: (sent: SentEvent) => void;
}) {
  const restoreFocus = useReturnFocus(open);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" onCloseAutoFocus={restoreFocus}>
        {/* Mounted per opening, so every opening starts from the default name and its sample. */}
        {open ? (
          <SendEventForm
            params={params}
            knownNames={knownNames}
            initialName={initialName}
            initialPayload={initialPayload}
            onSent={(sent) => {
              onOpenChange(false);
              onSent(sent);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function SendEventForm({
  params,
  knownNames,
  initialName: presetName,
  initialPayload,
  onSent,
}: {
  params: TenantParams;
  knownNames: readonly string[];
  initialName?: string | undefined;
  initialPayload?: string | undefined;
  onSent: (sent: SentEvent) => void;
}) {
  const id = useId();
  const ids = {
    form: `${id}-form`,
    list: `${id}-names`,
    name: `${id}-name`,
    nameHint: `${id}-name-hint`,
    nameError: `${id}-name-error`,
    payload: `${id}-payload`,
    payloadError: `${id}-payload-error`,
    key: `${id}-key`,
    keyError: `${id}-key-error`,
  };
  const [initialName] = useState(() => presetName ?? defaultEventName(knownNames));
  const [name, setName] = useState(initialName);
  const [payload, setPayload] = useState(() => initialPayload ?? samplePayloadText(initialName));
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const focusFirstInvalid = () =>
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = { name, payload, idempotencyKey };
    const parsed = sendEventFormSchema.safeParse(form);
    if (!parsed.success) {
      const next: Errors = {};
      for (const issue of parsed.error.issues) {
        const field = fieldFor(issue.path.join('.'));
        if (field && !next[field]) next[field] = issue.message;
      }
      setErrors(next);
      setFormError(undefined);
      focusFirstInvalid();
      return;
    }
    setErrors({});
    setFormError(undefined);
    setBusy(true);
    const result = await sendEventAction(params, form);
    setBusy(false);
    if (result.ok) {
      onSent(result.value);
      return;
    }
    const next: Errors = {};
    let unplaced: string | undefined;
    for (const [path, message] of Object.entries(result.fieldErrors ?? {})) {
      const field = fieldFor(path);
      if (field && !next[field]) next[field] = message;
      else unplaced ??= message;
    }
    setErrors(next);
    setFormError(Object.keys(next).length > 0 ? unplaced : (unplaced ?? result.error));
    focusFirstInvalid();
  }

  // What listens to each name, for the live hint. Read once per opening; contracts and flows
  // change rarely, and the hint is advisory (the gateway decides on send).
  const listeners = useQuery({
    queryKey: ['ws', params.ws, 'event-listeners'],
    queryFn: async () => {
      const result = await eventListenersAction(params);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    staleTime: 30_000,
    retry: false,
  });
  const listened = listeners.data ? listenerHint(name, listeners.data) : null;

  return (
    <>
      <DialogHeader>
        <DialogTitle>Send an event</DialogTitle>
        <DialogDescription>
          Publish an event through the gateway as you. It is validated, permission-checked and
          recorded on the ledger like any other.
        </DialogDescription>
      </DialogHeader>
      <form
        id={ids.form}
        ref={formRef}
        onSubmit={submit}
        noValidate
        className="flex min-w-0 flex-col gap-4"
      >
        {formError ? (
          <Alert variant="danger">
            <CircleX aria-hidden="true" />
            <AlertDescription>{formError}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.name}>Event name</Label>
          <Input
            id={ids.name}
            className="font-mono"
            list={ids.list}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? `${ids.nameError} ${ids.nameHint}` : ids.nameHint}
          />
          <datalist id={ids.list}>
            {knownNames.map((known) => (
              <option key={known} value={known} />
            ))}
          </datalist>
          <FieldError id={ids.nameError} message={errors.name} />
          {/* Polite live region: the hint follows the typed name without stealing focus. */}
          <p
            id={ids.nameHint}
            className="min-h-[1lh] text-[13px] text-muted-foreground"
            aria-live="polite"
          >
            {listened}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={ids.payload}>Payload (JSON)</Label>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setPayload(samplePayloadText(name.trim()))}
            >
              <WandSparkles aria-hidden="true" />
              Insert sample
            </Button>
          </div>
          <Textarea
            id={ids.payload}
            rows={10}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            variant="code"
            className="field-sizing-fixed"
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
            aria-invalid={errors.payload ? true : undefined}
            aria-describedby={errors.payload ? ids.payloadError : undefined}
          />
          <FieldError id={ids.payloadError} message={errors.payload} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.key}>
            Idempotency key <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id={ids.key}
            className="font-mono"
            placeholder="e.g. AA-24811:early"
            value={idempotencyKey}
            onChange={(e) => setIdempotencyKey(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={errors.idempotencyKey ? true : undefined}
            aria-describedby={errors.idempotencyKey ? ids.keyError : undefined}
          />
          <FieldError id={ids.keyError} message={errors.idempotencyKey} />
        </div>
      </form>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" form={ids.form} disabled={busy} aria-disabled={busy}>
          {busy ? (
            <Loader2 aria-hidden="true" className="animate-spin" />
          ) : (
            <Send aria-hidden="true" />
          )}
          Send event
        </Button>
      </DialogFooter>
    </>
  );
}
