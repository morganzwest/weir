'use client';

// "Shadow many tickets" on the Agent page (D-323): up to 30 handled HubSpot tickets replayed
// against one agent version, either an inbox's closed conversations in a date range or a pasted
// list of tickets. On success the batch page opens. Needs `agents:write`; the service checks again.

import { useQuery } from '@tanstack/react-query';
import { SHADOW_BATCH_COPY, SHADOW_BATCH_LIMITS } from '@weir/schemas';
import {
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
  RadioGroup,
  RadioGroupCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@weir/ui';
import { Inbox, ListOrdered, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import {
  shadowBatchesAction,
  shadowInboxesAction,
  startShadowBatchAction,
} from '../../actions/shadow';
import { FieldError } from '../../app/[org]/[ws]/contracts/_components/field-error';
import { batchHref, batchVersionLabel, defaultBatchRange } from '../../lib/shadow/batch';
import type { TenantParams } from '../../server/tenant-context';
import { ShadowVersionSelect, useShadowVersions } from './version-select';

type Source = 'inbox' | 'tickets';

export function StartShadowBatchDialog({
  open,
  onOpenChange,
  params,
  base,
  agentId,
  agentName,
  draftNext = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  /** `/{org}/{ws}`. */
  base: string;
  agentId: string;
  agentName: string;
  /** D-322: the number the agent's draft would be published as, when it has one. */
  draftNext?: number | null;
}) {
  const ids = {
    inbox: useId(),
    from: useId(),
    to: useId(),
    count: useId(),
    list: useId(),
    listHint: useId(),
  };
  const router = useRouter();
  const [source, setSource] = useState<Source>('inbox');
  const [inboxId, setInboxId] = useState<string>('');
  const [range, setRange] = useState(() => defaultBatchRange(new Date()));
  const [count, setCount] = useState('20');
  const [tickets, setTickets] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const versions = useShadowVersions(params, agentId, {
    hasDraft: draftNext !== null,
    enabled: open,
  });
  const [version, setVersion] = useState<string | null>(null);
  const picked = versions.picked(version);

  const inboxes = useQuery({
    queryKey: ['ws', params.ws, 'shadow', 'inboxes'],
    queryFn: async () => {
      const result = await shadowInboxesAction(params);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled: open && source === 'inbox',
    staleTime: 5 * 60_000,
    retry: false,
  });
  const inbox = inboxes.data?.find((i) => i.id === inboxId) ?? null;
  const recent = useQuery({
    queryKey: ['ws', params.ws, 'shadow', 'batches', agentId],
    queryFn: async () => {
      const result = await shadowBatchesAction(params, agentId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled: open,
    staleTime: 30_000,
  });

  const clear = (key: string) => {
    setError(null);
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _, ...rest } = e;
      return rest;
    });
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const found: Record<string, string> = {};
    const n = Number(count);
    if (source === 'inbox') {
      if (!inbox) found.inboxId = SHADOW_BATCH_COPY.inboxPlaceholder;
      if (!Number.isInteger(n) || n < 1 || n > SHADOW_BATCH_LIMITS.tickets) {
        found.count = SHADOW_BATCH_COPY.countInvalid;
      }
    } else if (!tickets.trim()) {
      found.tickets = SHADOW_BATCH_COPY.listEmpty;
    }
    if (Object.keys(found).length > 0) {
      setErrors(found);
      return;
    }
    setBusy(true);
    setError(null);
    const choice = versions.choice(picked);
    const result = await startShadowBatchAction(
      params,
      source === 'inbox' && inbox
        ? {
            source: 'inbox',
            agentId,
            inboxId: inbox.id,
            inboxName: inbox.name,
            closedFrom: range.from,
            closedTo: range.to,
            count: n,
            ...choice,
          }
        : { source: 'tickets', agentId, tickets, ...choice },
    );
    setBusy(false);
    if (!result.ok) {
      const fields = result.fieldErrors ?? {};
      if (Object.keys(fields).length > 0) setErrors(fields);
      else setError(result.error);
      return;
    }
    onOpenChange(false);
    router.push(batchHref(base, agentId, result.value.id));
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{SHADOW_BATCH_COPY.start}</DialogTitle>
            <DialogDescription>
              {SHADOW_BATCH_COPY.startHint} {agentName} writes its replies beside the team's.
            </DialogDescription>
          </DialogHeader>
          <RadioGroup
            value={source}
            onValueChange={(value) => {
              setSource(value as Source);
              setErrors({});
              setError(null);
            }}
            aria-label="Tickets"
            className="grid gap-2 sm:grid-cols-2"
          >
            <RadioGroupCard value="inbox" className="items-center gap-2" disabled={busy}>
              <Inbox aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              {SHADOW_BATCH_COPY.fromInbox}
            </RadioGroupCard>
            <RadioGroupCard value="tickets" className="items-center gap-2" disabled={busy}>
              <ListOrdered aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              {SHADOW_BATCH_COPY.fromList}
            </RadioGroupCard>
          </RadioGroup>

          {source === 'inbox' ? (
            <div className="grid gap-4">
              <div className="grid gap-2">
                <Label htmlFor={ids.inbox}>{SHADOW_BATCH_COPY.inboxLabel}</Label>
                <Select
                  value={inboxId}
                  onValueChange={(value) => {
                    setInboxId(value);
                    clear('inboxId');
                  }}
                  disabled={busy || inboxes.isLoading || !inboxes.data?.length}
                >
                  <SelectTrigger
                    id={ids.inbox}
                    className="w-full"
                    aria-invalid={errors.inboxId ? true : undefined}
                    aria-describedby={errors.inboxId ? `${ids.inbox}-error` : undefined}
                  >
                    <SelectValue
                      placeholder={
                        inboxes.isLoading ? 'Loading inboxes' : SHADOW_BATCH_COPY.inboxPlaceholder
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {(inboxes.data ?? []).map((i) => (
                      <SelectItem key={i.id} value={i.id}>
                        {i.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {inboxes.error ? (
                  <p role="alert" className="text-[13px] text-danger">
                    {inboxes.error.message}
                  </p>
                ) : inboxes.data && inboxes.data.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">{SHADOW_BATCH_COPY.noInboxes}</p>
                ) : null}
                <FieldError id={`${ids.inbox}-error`} message={errors.inboxId} />
              </div>
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="grid content-start gap-2">
                  <Label htmlFor={ids.from}>{SHADOW_BATCH_COPY.closedFrom}</Label>
                  <Input
                    id={ids.from}
                    type="date"
                    value={range.from}
                    max={range.to}
                    disabled={busy}
                    onChange={(e) => {
                      setRange((r) => ({ ...r, from: e.target.value }));
                      clear('closedFrom');
                    }}
                    aria-invalid={errors.closedFrom ? true : undefined}
                    aria-describedby={errors.closedFrom ? `${ids.from}-error` : undefined}
                  />
                </div>
                <div className="grid content-start gap-2">
                  <Label htmlFor={ids.to}>{SHADOW_BATCH_COPY.closedTo}</Label>
                  <Input
                    id={ids.to}
                    type="date"
                    value={range.to}
                    min={range.from}
                    disabled={busy}
                    onChange={(e) => {
                      setRange((r) => ({ ...r, to: e.target.value }));
                      clear('closedFrom');
                    }}
                  />
                </div>
                <div className="grid content-start gap-2">
                  <Label htmlFor={ids.count}>{SHADOW_BATCH_COPY.count}</Label>
                  <Input
                    id={ids.count}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={SHADOW_BATCH_LIMITS.tickets}
                    value={count}
                    disabled={busy}
                    onChange={(e) => {
                      setCount(e.target.value);
                      clear('count');
                    }}
                    aria-invalid={errors.count ? true : undefined}
                    aria-describedby={`${ids.count}-hint${errors.count ? ` ${ids.count}-error` : ''}`}
                  />
                </div>
              </div>
              <FieldError id={`${ids.from}-error`} message={errors.closedFrom} />
              <FieldError id={`${ids.count}-error`} message={errors.count} />
              <p id={`${ids.count}-hint`} className="-mt-2 text-[12.5px] text-muted-foreground">
                {SHADOW_BATCH_COPY.countHint}
              </p>
            </div>
          ) : (
            <div className="grid gap-2">
              <Label htmlFor={ids.list}>{SHADOW_BATCH_COPY.listLabel}</Label>
              <Textarea
                id={ids.list}
                rows={6}
                className="font-mono text-[13px]"
                value={tickets}
                disabled={busy}
                onChange={(e) => {
                  setTickets(e.target.value);
                  clear('tickets');
                }}
                aria-invalid={errors.tickets ? true : undefined}
                aria-describedby={`${ids.listHint}${errors.tickets ? ` ${ids.list}-error` : ''}`}
              />
              <p id={ids.listHint} className="text-[12.5px] text-muted-foreground">
                {SHADOW_BATCH_COPY.listHint}
              </p>
              <FieldError id={`${ids.list}-error`} message={errors.tickets} />
            </div>
          )}

          <ShadowVersionSelect
            value={picked}
            onChange={setVersion}
            options={versions.options}
            disabled={busy}
            label={SHADOW_BATCH_COPY.versionLabel}
          />
          {error ? (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          ) : null}
          {recent.data && recent.data.length > 0 ? (
            <div className="grid gap-1.5 border-t pt-4">
              <span className="font-medium text-[13px]">{SHADOW_BATCH_COPY.recent}</span>
              <ul className="grid gap-1 text-[13px]">
                {recent.data.slice(0, 5).map((b) => (
                  <li key={b.id}>
                    <Link
                      href={batchHref(base, agentId, b.id)}
                      onClick={() => onOpenChange(false)}
                      className="text-agent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {b.title}
                    </Link>{' '}
                    <span className="text-muted-foreground">· {batchVersionLabel(b)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {SHADOW_BATCH_COPY.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
