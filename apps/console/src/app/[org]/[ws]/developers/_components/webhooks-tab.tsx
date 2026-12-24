'use client';

// Developers > Webhooks (T7.7, FR-113, SEC-03, prototype gov-pages.md §3.4, D-13, D-40, D-124,
// D-165): the workspace's signed inbound endpoints with their URL, event name and received
// counter; Add endpoint (name and event name, the secret shown once); Send test (a signed test
// delivery through the real path); and, per endpoint, Recent deliveries, Rotate secret, Disable or
// Enable, and Delete with a typed confirmation; "How to sign deliveries" gives the header, the
// signed string, the time window and a Node.js sender. Owners and admins only. Secrets live in
// this component's state until the show-once dialog closes and are never sent anywhere else.

import type { WebhookDeliveryRow, WebhookRow } from '@weir/core';
import { EVENT_SHEET_PARAM, WEBHOOK_COPY, WEBHOOK_EVENT_NAME, webhookUrl } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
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
  EmptyState,
  Input,
  Label,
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
  CircleX,
  Copy,
  Inbox,
  Loader2,
  MoreHorizontal,
  Plus,
  Send,
  ShieldAlert,
  TriangleAlert,
  Webhook,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useState } from 'react';
import {
  createWebhookAction,
  deleteWebhookAction,
  listWebhookDeliveriesAction,
  listWebhooksAction,
  rotateWebhookAction,
  sendWebhookTestAction,
  setWebhookEnabledAction,
  webhookTestSampleAction,
} from '../../../../../actions/webhooks';
import { Ago } from '../../../../../components/ago';
import { SIGNING_COPY, webhookSigningExample } from '../../../../../lib/developers/webhook-signing';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { copyText } from '../../contracts/[id]/copy';
import { useReturnFocus } from '../../events/use-return-focus';

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

function formatTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone,
  }).format(new Date(iso));
}

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

type Secret = { title: string; description: string; value: string };
type Pending = {
  kind: 'rotate' | 'disable' | 'delete' | 'test' | 'deliveries';
  hook: WebhookRow;
} | null;

export function WebhooksTab({
  params,
  initial,
  apiBaseUrl,
  workspaceId,
  eventsHref,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  /** Null when the member may not manage webhooks (Owner and Admin only, SPEC §2.1, D-13). */
  initial: WebhookRow[] | null;
  /** The origin of webhook URLs: `https://hooks.{domain}` or the public api (webhookBaseUrl). */
  apiBaseUrl: string;
  workspaceId: string;
  eventsHref: string;
  timeZone: string;
  renderedAt: number;
}) {
  const [hooks, setHooks] = useState(initial);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<Secret | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(renderedAt);

  if (!hooks) {
    return (
      <EmptyState
        icon={ShieldAlert}
        headingLevel={2}
        title="Only owners and admins can manage webhooks"
        description="Ask an owner or admin of your organisation to add an endpoint for you."
      />
    );
  }

  async function refresh() {
    const result = await listWebhooksAction(params);
    if (result.ok) {
      setHooks(result.value);
      setNow(Date.now());
    }
  }

  const close = () => setPending(null);

  async function rotate(hook: WebhookRow) {
    setBusy(true);
    const result = await rotateWebhookAction(params, hook.id);
    setBusy(false);
    if (!result.ok) {
      toast.error('Secret not rotated', { description: result.error });
      return;
    }
    close();
    setSecret({
      title: 'Secret rotated',
      description: 'Copy the new signing secret now; it will not be shown again.',
      value: result.value.secret,
    });
  }

  async function toggle(hook: WebhookRow, enabled: boolean) {
    setBusy(true);
    const result = await setWebhookEnabledAction(params, hook.id, enabled);
    setBusy(false);
    if (!result.ok) {
      toast.error(enabled ? 'Webhook not enabled' : 'Webhook not disabled', {
        description: result.error,
      });
      return;
    }
    close();
    toast.success(enabled ? 'Webhook enabled' : 'Webhook disabled', { description: hook.name });
    await refresh();
  }

  const urlOf = (hook: WebhookRow) => webhookUrl(apiBaseUrl, workspaceId, hook.slug);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13.5px] text-muted-foreground">
          Inbound endpoints turn third-party webhooks into typed events. Signatures are verified
          with HMAC-SHA256.
        </p>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden="true" />
          Add endpoint
        </Button>
      </div>

      {hooks.length === 0 ? (
        <EmptyState
          icon={Webhook}
          headingLevel={2}
          title="No inbound webhooks"
          description="Add one to receive events from your PMS, CRM or chat channels."
        />
      ) : (
        <Table aria-label="Inbound webhooks">
          <TableHeader>
            <TableRow>
              <TableHead>Endpoint</TableHead>
              <TableHead className="max-sm:hidden">Publishes</TableHead>
              <TableHead className="max-sm:hidden">Received</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {hooks.map((hook) => (
              <TableRow key={hook.id} data-webhook-id={hook.id}>
                <TableCell className="max-w-[22rem] align-top max-sm:max-w-[13rem] lg:max-w-[30rem]">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium">
                    {hook.name}
                    {hook.channel ? <Badge variant="outline">Web chat</Badge> : null}
                  </div>
                  <button
                    type="button"
                    title={urlOf(hook)}
                    className="mt-0.5 flex w-full min-w-0 items-center gap-1 rounded-sm text-left font-mono text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => void copyText(urlOf(hook), 'URL copied')}
                  >
                    <span className="sr-only">Copy URL </span>
                    <span className="min-w-0 truncate">{urlOf(hook)}</span>
                    <Copy aria-hidden="true" className="size-3 flex-none" />
                  </button>
                  <div className="mt-1 text-[12.5px] text-muted-foreground sm:hidden">
                    Publishes{' '}
                    <code className="font-mono text-foreground">
                      <DottedName name={hook.eventName} />
                    </code>
                  </div>
                </TableCell>
                <TableCell className="align-top max-sm:hidden">
                  <code className="font-mono text-[12.5px]">
                    <DottedName name={hook.eventName} />
                  </code>
                </TableCell>
                <TableCell className="whitespace-nowrap align-top max-sm:hidden">
                  <div className="tabular-nums">{hook.receivedCount.toLocaleString('en-GB')}</div>
                  <div className="text-[12.5px] text-muted-foreground">
                    {hook.lastReceivedAt ? (
                      <Ago iso={hook.lastReceivedAt} now={now} timeZone={timeZone} prefix="Last " />
                    ) : (
                      'Never'
                    )}
                  </div>
                </TableCell>
                <TableCell className="align-top">
                  {hook.status === 'active' ? (
                    <StatusBadge status="active" />
                  ) : (
                    <StatusBadge status="paused" label="Disabled" />
                  )}
                </TableCell>
                <TableCell className="align-top">
                  <div className="flex items-center justify-end gap-1">
                    {hook.channel === null && hook.status === 'active' ? (
                      <Button
                        variant="outline"
                        size="xs"
                        aria-label={`Send test to ${hook.name}`}
                        onClick={() => setPending({ kind: 'test', hook })}
                      >
                        <Send aria-hidden="true" />
                        <span className="max-sm:sr-only">Send test</span>
                      </Button>
                    ) : null}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`More actions for ${hook.name}`}
                        >
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {hook.channel === null ? (
                          <DropdownMenuItem
                            onSelect={() => setPending({ kind: 'deliveries', hook })}
                          >
                            Recent deliveries
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuItem onSelect={() => setPending({ kind: 'rotate', hook })}>
                          Rotate secret
                        </DropdownMenuItem>
                        {hook.status === 'active' ? (
                          <DropdownMenuItem onSelect={() => setPending({ kind: 'disable', hook })}>
                            Disable
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem onSelect={() => void toggle(hook, true)}>
                            Enable
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          onSelect={() => setPending({ kind: 'delete', hook })}
                        >
                          Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <SigningCard
        url={(() => {
          // A plain webhook's URL (web chat channels take guest messages, not any JSON).
          const plain = hooks.find((hook) => !hook.channel);
          return plain ? urlOf(plain) : webhookUrl(apiBaseUrl, workspaceId, '{slug}');
        })()}
      />

      <CreateWebhookDialog
        open={creating}
        onOpenChange={setCreating}
        params={params}
        onCreated={(value) => {
          setCreating(false);
          setSecret({
            title: 'Endpoint created',
            description: 'Copy the signing secret now; it will not be shown again.',
            value,
          });
          void refresh();
        }}
      />
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={pending?.kind === 'rotate'}
        onOpenChange={(open) => !open && close()}
        busy={busy}
        title={`Rotate the secret of “${pending?.hook.name ?? ''}”?`}
        description="Deliveries signed with the current secret fail with 401 from now on. Update the sender with the new secret straight away."
        confirm="Rotate secret"
        destructive
        onConfirm={() => pending && void rotate(pending.hook)}
      />
      <ConfirmDialog
        open={pending?.kind === 'disable'}
        onOpenChange={(open) => !open && close()}
        busy={busy}
        title={`Disable “${pending?.hook.name ?? ''}”?`}
        description="Senders get 404 until you enable it again, and nothing they send in the meantime is kept."
        confirm="Disable"
        destructive
        onConfirm={() => pending && void toggle(pending.hook, false)}
      />
      <DeleteWebhookDialog
        hook={pending?.kind === 'delete' ? pending.hook : null}
        params={params}
        onClose={close}
        onDeleted={(hook) => {
          close();
          toast.success('Webhook deleted', { description: hook.name });
          void refresh();
        }}
      />
      <TestDeliveryDialog
        hook={pending?.kind === 'test' ? pending.hook : null}
        params={params}
        eventsHref={eventsHref}
        onClose={close}
      />
      <DeliveriesDialog
        hook={pending?.kind === 'deliveries' ? pending.hook : null}
        params={params}
        eventsHref={eventsHref}
        timeZone={timeZone}
        onClose={close}
      />
    </div>
  );
}

function CreateWebhookDialog({
  open,
  onOpenChange,
  params,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  onCreated: (secret: string) => void;
}) {
  const ids = { name: useId(), nameError: useId(), event: useId(), eventError: useId() };
  const [name, setName] = useState('');
  const [eventName, setEventName] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const restoreFocus = useReturnFocus(open);

  function reset() {
    setName('');
    setEventName('');
    setErrors({});
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const local: Record<string, string> = {};
    if (name.trim().length < 3) local.name = WEBHOOK_COPY.nameRequired;
    if (!WEBHOOK_EVENT_NAME.test(eventName.trim())) local.eventName = WEBHOOK_COPY.eventInvalid;
    setErrors(local);
    if (Object.keys(local).length > 0) return;
    setBusy(true);
    const result = await createWebhookAction(params, { name, eventName });
    setBusy(false);
    if (!result.ok) {
      if (result.fields) setErrors(result.fields);
      else toast.error('Endpoint not created', { description: result.error });
      return;
    }
    toast.success('Endpoint created', { description: result.value.webhook.name });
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
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Add inbound webhook</DialogTitle>
            <DialogDescription>
              Each signed delivery to the endpoint is published as this event.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.name}>Name</Label>
            <Input
              id={ids.name}
              value={name}
              placeholder="e.g. Housekeeping app"
              autoComplete="off"
              maxLength={100}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? ids.nameError : undefined}
              onChange={(event) => setName(event.target.value)}
            />
            <FieldError id={ids.nameError} message={errors.name} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.event}>Publishes event</Label>
            <Input
              id={ids.event}
              value={eventName}
              placeholder="housekeeping.room.ready"
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              className="font-mono"
              aria-invalid={errors.eventName ? true : undefined}
              aria-describedby={errors.eventName ? ids.eventError : undefined}
              onChange={(event) => setEventName(event.target.value)}
            />
            <FieldError id={ids.eventError} message={errors.eventName} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy} aria-disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Create endpoint
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** An event name that may wrap only after its dots (`guest.` `message.` `received`), never mid-word. */
function DottedName({ name }: { name: string }) {
  const parts = name.split('.');
  return parts.map((part, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed name, in order.
    <span key={index}>
      {part}
      {index < parts.length - 1 ? (
        <>
          .<wbr />
        </>
      ) : null}
    </span>
  ));
}

/** "How to sign deliveries" (FR-113, D-124): the header, the signed string and a sender. */
function SigningCard({ url }: { url: string }) {
  const example = webhookSigningExample(url);
  return (
    <Card className="min-w-0">
      <CardHead
        title={SIGNING_COPY.title}
        description={SIGNING_COPY.description}
        action={
          <Button
            variant="ghost"
            size="xs"
            onClick={() => void copyText(example, 'Example copied')}
          >
            <Copy aria-hidden="true" />
            Copy
          </Button>
        }
      />
      <CardContent className="flex min-w-0 flex-col gap-3">
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-[13px] text-muted-foreground">
          {SIGNING_COPY.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <section
          aria-label="Signed delivery in Node.js"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
          tabIndex={0}
          className="overflow-auto rounded-lg bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <pre className="w-fit min-w-full whitespace-pre px-3.5 py-3 font-mono text-[12.5px] leading-[1.6]">
            {example}
          </pre>
        </section>
      </CardContent>
    </Card>
  );
}

function SecretDialog({ secret, onClose }: { secret: Secret | null; onClose: () => void }) {
  return (
    <Dialog open={secret !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{secret?.title}</DialogTitle>
          <DialogDescription>{secret?.description}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Input
            readOnly
            value={secret?.value ?? ''}
            aria-label="Signing secret"
            className="font-mono text-[12.5px]"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Copy secret"
            onClick={() => secret && void copyText(secret.value, 'Signing secret copied')}
          >
            <Copy aria-hidden="true" />
          </Button>
        </div>
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            Store it in the sender’s secrets. Anyone with it can send events to this endpoint.
          </AlertDescription>
        </Alert>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button">Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteWebhookDialog({
  hook,
  params,
  onClose,
  onDeleted,
}: {
  hook: WebhookRow | null;
  params: TenantParams;
  onClose: () => void;
  onDeleted: (hook: WebhookRow) => void;
}) {
  const open = hook !== null;
  const restoreFocus = useReturnFocus(open);
  const inputId = useId();
  const errorId = useId();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const matches = hook !== null && typed.trim() === hook.name;

  useEffect(() => {
    if (!open) {
      setTyped('');
      setError(undefined);
    }
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!hook || busy) return;
    if (!matches) {
      setError(`Type ${hook.name} to confirm.`);
      return;
    }
    setBusy(true);
    const result = await deleteWebhookAction(params, hook.id);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onDeleted(hook);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Delete {hook?.name}?</DialogTitle>
            <DialogDescription>
              Senders get 404 from now on and the secret stops working. Events it already published
              and its ledger entries stay. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={inputId}>
              Type <span className="font-mono">{hook?.name}</span> to confirm
            </Label>
            <Input
              id={inputId}
              autoComplete="off"
              value={typed}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => {
                setTyped(event.target.value);
                setError(undefined);
              }}
            />
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={busy || !matches}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Delete webhook
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TestDeliveryDialog({
  hook,
  params,
  eventsHref,
  onClose,
}: {
  hook: WebhookRow | null;
  params: TenantParams;
  eventsHref: string;
  onClose: () => void;
}) {
  const open = hook !== null;
  const router = useRouter();
  const restoreFocus = useReturnFocus(open);
  const payloadId = useId();
  const hintId = useId();
  const errorId = useId();
  const [payload, setPayload] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!hook) {
      setPayload(null);
      setError(undefined);
      return;
    }
    let live = true;
    void webhookTestSampleAction(params, hook.id).then((result) => {
      if (live) setPayload(result.ok ? result.value : '{}');
    });
    return () => {
      live = false;
    };
  }, [hook, params]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!hook || busy || payload === null) return;
    setBusy(true);
    const result = await sendWebhookTestAction(params, hook.id, payload);
    setBusy(false);
    if (!result.ok) {
      if (result.fields?.payload) setError(result.fields.payload);
      else toast.error('Test not sent', { description: result.error });
      return;
    }
    const { eventId, accepted, duplicate, reason, runCount } = result.value;
    const view = {
      label: 'View',
      onClick: () => router.push(`${eventsHref}?${EVENT_SHEET_PARAM}=${eventId}`),
    };
    if (accepted) {
      toast.success('Test delivery accepted', {
        description: `${eventId} triggered ${runCount} ${runCount === 1 ? 'run' : 'runs'}.`,
        action: view,
      });
    } else if (duplicate) {
      toast.info('Test delivery was a duplicate', {
        description: `The same payload was just sent as ${eventId}.`,
        action: view,
      });
    } else {
      toast.error('Test delivery blocked', { description: reason ?? eventId, action: view });
    }
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Send a test to {hook?.name}</DialogTitle>
            <DialogDescription>
              Weir signs the payload with this endpoint’s secret and delivers it through the real
              path as a test event. It starts test runs only and is not counted as received.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={payloadId}>Payload (JSON)</Label>
            <Textarea
              id={payloadId}
              value={payload ?? ''}
              disabled={payload === null}
              rows={8}
              spellCheck={false}
              className="font-mono text-[12.5px]"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${hintId} ${errorId}` : hintId}
              onChange={(event) => {
                setPayload(event.target.value);
                setError(undefined);
              }}
            />
            <p id={hintId} className="text-[12.5px] text-muted-foreground">
              Publishes <code className="font-mono">{hook?.eventName}</code>. A JSON object of at
              most 64 KB.
            </p>
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy || payload === null}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Send test
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeliveryOutcome({ row }: { row: WebhookDeliveryRow }) {
  switch (row.outcome) {
    case 'accepted':
      return <StatusBadge status="accepted" />;
    case 'blocked':
      return <StatusBadge status="blocked" />;
    case 'duplicate':
      return <StatusBadge status="skipped" label="Duplicate" />;
    default:
      return <StatusBadge status="pending" label="Processing" />;
  }
}

function DeliveriesDialog({
  hook,
  params,
  eventsHref,
  timeZone,
  onClose,
}: {
  hook: WebhookRow | null;
  params: TenantParams;
  eventsHref: string;
  timeZone: string;
  onClose: () => void;
}) {
  const open = hook !== null;
  const restoreFocus = useReturnFocus(open);
  const [rows, setRows] = useState<WebhookDeliveryRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setRows(null);
    setFailed(false);
    if (!hook) return;
    let live = true;
    void listWebhookDeliveriesAction(params, hook.id).then((result) => {
      if (!live) return;
      if (result.ok) setRows(result.value);
      else setFailed(true);
    });
    return () => {
      live = false;
    };
  }, [hook, params]);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        onCloseAutoFocus={restoreFocus}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>Recent deliveries to {hook?.name}</DialogTitle>
          <DialogDescription>
            The latest signed deliveries from the last seven days. Bodies are kept only in the
            events they became.
          </DialogDescription>
        </DialogHeader>
        {failed ? (
          <p className="text-[13px] text-danger">Deliveries could not be loaded. Try again.</p>
        ) : rows === null ? (
          <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            Loading deliveries…
          </p>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Inbox}
            headingLevel={3}
            title="No deliveries yet"
            description="Signed deliveries from the last seven days appear here."
          />
        ) : (
          <Table aria-label="Recent deliveries">
            <TableHeader>
              <TableRow>
                <TableHead>Received</TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead className="max-sm:hidden">Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="whitespace-nowrap align-top">
                    {formatTime(row.receivedAt, timeZone)}
                    {row.test ? (
                      <Badge variant="outline" className="ml-1.5">
                        Test
                      </Badge>
                    ) : null}
                  </TableCell>
                  <TableCell className="align-top">
                    {row.eventId ? (
                      <Link
                        href={`${eventsHref}?${EVENT_SHEET_PARAM}=${row.eventId}`}
                        className="break-all font-mono text-[12px] underline-offset-2 hover:underline"
                      >
                        {row.eventId}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">None</span>
                    )}
                  </TableCell>
                  <TableCell className="align-top">
                    <DeliveryOutcome row={row} />
                    {row.reason ? (
                      <div className="mt-1 text-[12.5px] text-muted-foreground">{row.reason}</div>
                    ) : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap align-top text-muted-foreground max-sm:hidden">
                    {formatBytes(row.bodyBytes)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Close
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
