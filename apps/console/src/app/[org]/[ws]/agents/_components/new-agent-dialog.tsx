'use client';

// "New agent" (prototype agents-pages §1, SPEC FR-40, D-120): name, a model from any connected
// provider, purpose, one event it listens to, the daily budget and the contracts it may call.
// The first failure shows under its field and takes focus. Ticking a high-risk contract asks
// first (agents#12), as the Access tab does.

import type { AgentContractOption, AgentFormOptions } from '@weir/core';
import type { AgentDetail } from '@weir/schemas';
import {
  Button,
  Checkbox,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  RiskBadge,
  Skeleton,
  Textarea,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useId, useRef, useState } from 'react';
import { createAgentAction } from '../../../../../actions/agents';
import {
  type FormErrors,
  initialNewAgentValues,
  type NewAgentValues,
  newlyGrantedHighRisk,
  validateNewAgent,
} from '../../../../../lib/agents/form';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { firstConnectedModel, ModelSelect } from './model-select';

const FIELD_ORDER = ['name', 'model', 'listensTo', 'budget'] as const;

export function NewAgentForm({
  params,
  base,
  options,
  initial,
  onDone,
}: {
  params: TenantParams;
  base: string;
  options: AgentFormOptions | undefined;
  /** Prefills the form, for example from a setup guide template (R4, D-210). */
  initial?: (options: AgentFormOptions) => Partial<NewAgentValues>;
  onDone: (agent: AgentDetail) => void;
}) {
  if (!options) {
    return (
      <div className="grid gap-3" aria-busy="true">
        <DialogHeader>
          <DialogTitle>New agent</DialogTitle>
          <DialogDescription>Loading the models and contracts…</DialogDescription>
        </DialogHeader>
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  return (
    <Form
      params={params}
      base={base}
      options={options}
      initial={initial?.(options)}
      onDone={onDone}
    />
  );
}

function Form({
  params,
  base,
  options,
  initial,
  onDone,
}: {
  params: TenantParams;
  base: string;
  options: AgentFormOptions;
  initial: Partial<NewAgentValues> | undefined;
  onDone: (agent: AgentDetail) => void;
}) {
  const ids = {
    name: useId(),
    model: useId(),
    modelHint: useId(),
    purpose: useId(),
    listensTo: useId(),
    listensHint: useId(),
    budget: useId(),
    form: useId(),
  };
  const err = (key: string) => `${ids.form}-${key}-error`;
  const [values, setValues] = useState<NewAgentValues>(() => ({
    ...initialNewAgentValues(firstConnectedModel(options.models)),
    ...initial,
  }));
  const [errors, setErrors] = useState<FormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRisk, setConfirmRisk] = useState<string[] | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const anyConnected = options.models.some((g) => g.connected && g.models.length > 0);

  const set = <K extends keyof NewAgentValues>(key: K, value: NewAgentValues[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _, ...rest } = e;
      return rest;
    });
  };

  const focusFirst = (found: FormErrors) => {
    const first = FIELD_ORDER.find((key) => key in found);
    if (!first) return;
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
    });
  };

  async function create(confirmHighRisk: boolean) {
    const result = validateNewAgent(values);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirst(result.errors);
      return;
    }
    setBusy(true);
    setFormError(null);
    const saved = await createAgentAction(params, {
      ...result.input,
      ...(confirmHighRisk ? { confirmHighRisk: true } : {}),
    });
    setBusy(false);
    setConfirmRisk(null);
    if (saved.ok) {
      onDone(saved.value);
      return;
    }
    const fields = saved.fieldErrors ?? {};
    const mapped: FormErrors = {};
    if (fields.name) mapped.name = fields.name;
    if (fields.model || fields.provider) mapped.model = fields.model ?? fields.provider ?? '';
    if (fields.dailyBudgetPence) mapped.budget = fields.dailyBudgetPence;
    if (saved.code === 'conflict' && !fields.name && /name/i.test(saved.error)) {
      mapped.name = saved.error;
    }
    if (saved.error.startsWith('Connect ')) mapped.model = saved.error;
    if (Object.keys(mapped).length > 0) {
      setErrors(mapped);
      focusFirst(mapped);
    } else {
      setFormError(saved.error);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const result = validateNewAgent(values);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirst(result.errors);
      return;
    }
    const risky = newlyGrantedHighRisk([], values.contractIds, options.contracts);
    if (risky.length > 0) {
      setConfirmRisk(risky);
      return;
    }
    void create(false);
  }

  const toggleContract = (contract: AgentContractOption, checked: boolean) =>
    set(
      'contractIds',
      checked
        ? [...values.contractIds, contract.id]
        : values.contractIds.filter((id) => id !== contract.id),
    );
  const grantable = options.contracts.filter((c) => c.status === 'active');

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New agent</DialogTitle>
        <DialogDescription>
          Pick any connected provider. You can switch models later without touching the flows that
          use this agent.
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-1.5">
        <Label htmlFor={ids.name}>Name</Label>
        <Input
          id={ids.name}
          data-field="name"
          autoFocus
          maxLength={80}
          placeholder="e.g. Housekeeping Coordinator"
          value={values.name}
          onChange={(e) => set('name', e.target.value)}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? err('name') : undefined}
        />
        <FieldError id={err('name')} message={errors.name} />
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={ids.model}>Model</Label>
        <div data-field="model" tabIndex={-1} className="outline-none">
          <ModelSelect
            id={ids.model}
            groups={options.models}
            value={values.model}
            onChange={(choice) => set('model', choice)}
            invalid={Boolean(errors.model)}
            describedBy={
              [anyConnected ? null : ids.modelHint, errors.model ? err('model') : null]
                .filter(Boolean)
                .join(' ') || undefined
            }
          />
        </div>
        {anyConnected ? null : (
          <p id={ids.modelHint} className="text-[13px] text-muted-foreground">
            Connect a model provider in{' '}
            <Link className="underline" href={`${base}/settings/providers`}>
              Settings
            </Link>{' '}
            first.
          </p>
        )}
        <FieldError id={err('model')} message={errors.model} />
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={ids.purpose}>Purpose</Label>
        <Textarea
          id={ids.purpose}
          rows={2}
          maxLength={500}
          placeholder="What this agent is for, in one or two sentences"
          value={values.purpose}
          onChange={(e) => set('purpose', e.target.value)}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-[1fr_160px]">
        <div className="grid content-start gap-1.5">
          <Label htmlFor={ids.listensTo}>Listens to (optional)</Label>
          <Input
            id={ids.listensTo}
            data-field="listensTo"
            className="font-mono"
            placeholder="guest.message.received"
            value={values.listensTo}
            onChange={(e) => set('listensTo', e.target.value)}
            aria-invalid={errors.listensTo ? true : undefined}
            aria-describedby={[ids.listensHint, errors.listensTo ? err('listensTo') : null]
              .filter(Boolean)
              .join(' ')}
          />
          <p id={ids.listensHint} className="text-[13px] text-muted-foreground">
            Events that start a conversation turn for this agent.
          </p>
          <FieldError id={err('listensTo')} message={errors.listensTo} />
        </div>
        <div className="grid content-start gap-1.5">
          <Label htmlFor={ids.budget}>Daily budget (£)</Label>
          <Input
            id={ids.budget}
            data-field="budget"
            type="number"
            inputMode="decimal"
            min={1}
            step="any"
            value={values.budget}
            onChange={(e) => set('budget', e.target.value)}
            aria-invalid={errors.budget ? true : undefined}
            aria-describedby={errors.budget ? err('budget') : undefined}
          />
          <FieldError id={err('budget')} message={errors.budget} />
        </div>
      </div>

      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-2 font-medium text-sm">Contracts it may call</legend>
        {grantable.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No contracts in this workspace yet.</p>
        ) : (
          <div className="grid max-h-48 grid-cols-1 gap-1 overflow-y-auto rounded-md border p-2">
            {grantable.map((contract) => {
              const id = `${ids.form}-ctr-${contract.id}`;
              return (
                <div
                  key={contract.id}
                  className="flex min-w-0 items-center gap-2.5 rounded-sm px-1 py-1"
                >
                  <Checkbox
                    id={id}
                    checked={values.contractIds.includes(contract.id)}
                    onCheckedChange={(checked) => toggleContract(contract, checked === true)}
                  />
                  <Label htmlFor={id} className="min-w-0 flex-1 font-normal">
                    <code
                      className="block min-w-0 truncate font-mono text-[13px]"
                      title={contract.name}
                    >
                      {contract.name}
                    </code>
                  </Label>
                  <RiskBadge risk={contract.risk} className="flex-none" />
                </div>
              );
            })}
          </div>
        )}
      </fieldset>

      {formError ? <FieldError id={`${ids.form}-form-error`} message={formError} /> : null}

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={busy}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={busy} aria-disabled={busy}>
          {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          Create agent
        </Button>
      </DialogFooter>

      <ConfirmDialog
        open={confirmRisk !== null}
        onOpenChange={(open) => !open && setConfirmRisk(null)}
        busy={busy}
        title="Grant a high-risk contract?"
        description={
          <>
            <code className="font-mono">{(confirmRisk ?? []).join(', ')}</code> can move money or
            change bookings. Make sure its flow has a human approval step before any side effect.
          </>
        }
        confirm="Grant access"
        destructive
        onConfirm={() => void create(true)}
      />
    </form>
  );
}
