'use client';

// Duplicate an agent or a Jev (D-262): the name (suggested "Copy of …") and what to copy besides
// the configuration: knowledge (agents only), contract grants and subscriptions, all on by default.
// The copy starts paused at version 1. Granting a high-risk contract to the copy needs the FR-32
// confirmation here; deprecated contracts are never copied; a Jev whose rules use its events or
// contracts keeps those options on. Opened from the agent and Jev pages and the list cards.

import { useQuery } from '@tanstack/react-query';
import type { DuplicateAgentOptions, DuplicatedAgent } from '@weir/core';
import { AGENT_COPY, AGENT_LIMITS, AGENT_VERSION_COPY } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Skeleton,
} from '@weir/ui';
import { Loader2, TriangleAlert } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { duplicateAgentAction, duplicateOptionsAction } from '../../../../../actions/agents';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

type CopyKey = 'copyKnowledge' | 'copyContracts' | 'copySubscriptions';

/** Fields the dialog shows an error beside; any other (the model, a rule) is said above the buttons. */
const DIALOG_FIELDS = new Set([
  'name',
  'copyKnowledge',
  'copyContracts',
  'copySubscriptions',
  'confirmHighRisk',
]);

export function DuplicateAgentDialog({
  open,
  onOpenChange,
  params,
  workspaceId,
  agentId,
  onDuplicated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  workspaceId: string;
  /** The agent or Jev to copy; null while closed. */
  agentId: string | null;
  onDuplicated: (copy: DuplicatedAgent) => void;
}) {
  const restoreFocus = useReturnFocus(open);
  const options = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'duplicate-options', agentId],
    queryFn: async () => {
      const result = await duplicateOptionsAction(params, agentId);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    enabled: open && agentId !== null,
    staleTime: 0,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        {options.data ? (
          <DuplicateForm
            key={options.data.id}
            params={params}
            options={options.data}
            onDone={(copy) => {
              onOpenChange(false);
              onDuplicated(copy);
            }}
          />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Duplicate</DialogTitle>
              <DialogDescription>
                {options.isError ? options.error.message : 'Loading what can be copied…'}
              </DialogDescription>
            </DialogHeader>
            {options.isError ? null : (
              <div className="grid gap-2" aria-hidden="true">
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-5 w-1/2" />
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function DuplicateForm({
  params,
  options,
  onDone,
}: {
  params: TenantParams;
  options: DuplicateAgentOptions;
  onDone: (copy: DuplicatedAgent) => void;
}) {
  const ids = { name: useId(), nameError: useId(), copy: useId(), risk: useId() };
  const isJev = options.kind === 'jev';
  const [name, setName] = useState(options.suggestedName);
  const [copy, setCopy] = useState<Record<CopyKey, boolean>>({
    copyKnowledge: !isJev,
    copyContracts: true,
    copySubscriptions: true,
  });
  const [confirmRisk, setConfirmRisk] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const active = options.contracts.filter((c) => c.status === 'active');
  const deprecated = options.contracts.filter((c) => c.status !== 'active');
  const highRisk = copy.copyContracts ? active.filter((c) => c.risk === 'high') : [];
  const what = isJev ? 'decision agent' : 'agent';

  // A Jev's rules need their events and contracts: those options stay on (D-262).
  const locked: Record<CopyKey, string | null> = {
    copyKnowledge: null,
    copyContracts: isJev && options.rulesUseContracts ? 'Its rules call these contracts.' : null,
    copySubscriptions: isJev && options.rulesUseEvents ? 'Its rules use these events.' : null,
  };
  const choices: { key: CopyKey; label: string; detail: string }[] = [
    ...(isJev
      ? []
      : [
          {
            key: 'copyKnowledge' as const,
            label: 'Knowledge it can read',
            detail:
              options.knowledge.length === 0
                ? 'None'
                : options.knowledge.map((k) => k.name).join(', '),
          },
        ]),
    {
      key: 'copyContracts',
      label: 'Contracts it may call',
      detail: active.length === 0 ? 'None' : active.map((c) => c.name).join(', '),
    },
    {
      key: 'copySubscriptions',
      label: 'Events it listens to',
      detail: options.subscribes.length === 0 ? 'None' : options.subscribes.join(', '),
    },
  ];

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (highRisk.length > 0 && !confirmRisk) {
      setErrors({ confirmHighRisk: AGENT_COPY.confirmHighRisk });
      return;
    }
    setBusy(true);
    const result = await duplicateAgentAction(params, options.id, {
      name,
      ...copy,
      ...(highRisk.length > 0 ? { confirmHighRisk: true } : {}),
    });
    setBusy(false);
    if (result.ok) {
      onDone(result.value);
      return;
    }
    const fields: Record<string, string> = { ...(result.fieldErrors ?? {}) };
    if (result.code === 'conflict' && result.error === AGENT_COPY.nameTaken) {
      fields.name = result.error;
    }
    // A model the price list no longer has, or a Jev rule that no longer fits its contract
    // (D-260), has no field here: say it above the buttons instead of failing silently.
    const shown = Object.fromEntries(
      Object.entries(fields).filter(([key]) => DIALOG_FIELDS.has(key)),
    );
    const other = Object.keys(fields).filter((key) => !DIALOG_FIELDS.has(key));
    if (Object.keys(shown).length === 0 || other.length > 0) {
      shown.form = other.some((key) => key.startsWith('rules.'))
        ? AGENT_VERSION_COPY.duplicateRulesBroken
        : result.error;
    }
    setErrors(shown);
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Duplicate {options.name}?</DialogTitle>
        <DialogDescription>
          The copy has the same configuration and starts paused, at version 1. It does nothing until
          you activate it.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor={ids.name}>Name</Label>
        <Input
          id={ids.name}
          value={name}
          maxLength={AGENT_LIMITS.nameMax}
          autoComplete="off"
          disabled={busy}
          onChange={(e) => {
            setName(e.target.value);
            setErrors(({ name: _, ...rest }) => rest);
          }}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? ids.nameError : undefined}
        />
        <FieldError id={ids.nameError} message={errors.name} />
      </div>
      <fieldset className="grid gap-2.5" aria-describedby={`${ids.copy}-hint`}>
        <legend className="mb-1 font-medium text-[13.5px]">Also copy</legend>
        <p id={`${ids.copy}-hint`} className="sr-only">
          The configuration is always copied.
        </p>
        {choices.map(({ key, label, detail }) => {
          const id = `${ids.copy}-${key}`;
          const lockedBy = locked[key];
          return (
            <div key={key} className="flex items-start gap-2.5">
              <Checkbox
                id={id}
                className="mt-0.5"
                checked={lockedBy ? true : copy[key]}
                disabled={busy || lockedBy !== null}
                aria-describedby={`${id}-detail`}
                onCheckedChange={(checked) => {
                  setCopy((c) => ({ ...c, [key]: checked === true }));
                  setErrors(({ [key]: _, confirmHighRisk: __, ...rest }) => rest);
                  if (key === 'copyContracts') setConfirmRisk(false);
                }}
              />
              <div className="min-w-0 flex-1">
                <Label htmlFor={id} className="font-normal">
                  {label}
                </Label>
                <p id={`${id}-detail`} className="break-words text-[12.5px] text-muted-foreground">
                  {lockedBy ? `${lockedBy} ` : ''}
                  {detail}
                </p>
                <FieldError id={`${id}-error`} message={errors[key]} />
              </div>
            </div>
          );
        })}
      </fieldset>
      {deprecated.length > 0 && copy.copyContracts ? (
        <p className="text-[12.5px] text-muted-foreground">
          Not copied, deprecated: {deprecated.map((c) => c.name).join(', ')}.
        </p>
      ) : null}
      {highRisk.length > 0 ? (
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="grid gap-2">
            <span>
              <code className="font-mono">{highRisk.map((c) => c.name).join(', ')}</code> can move
              money or change bookings. Make sure its flow has a human approval step before any side
              effect.
            </span>
            <span className="flex items-start gap-2 text-foreground">
              <Checkbox
                id={ids.risk}
                className="mt-0.5"
                checked={confirmRisk}
                disabled={busy}
                aria-invalid={errors.confirmHighRisk ? true : undefined}
                aria-describedby={errors.confirmHighRisk ? `${ids.risk}-error` : undefined}
                onCheckedChange={(checked) => {
                  setConfirmRisk(checked === true);
                  setErrors(({ confirmHighRisk: _, ...rest }) => rest);
                }}
              />
              <Label htmlFor={ids.risk} className="font-normal">
                Grant{' '}
                {highRisk.length === 1 ? 'this high-risk contract' : 'these high-risk contracts'} to
                the copy
              </Label>
            </span>
            <FieldError id={`${ids.risk}-error`} message={errors.confirmHighRisk} />
          </AlertDescription>
        </Alert>
      ) : null}
      {errors.form ? (
        <p role="alert" className="text-[13px] text-danger">
          {errors.form}
        </p>
      ) : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={busy}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={busy || name.trim() === ''} aria-disabled={busy}>
          {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          Duplicate {what}
        </Button>
      </DialogFooter>
    </form>
  );
}
