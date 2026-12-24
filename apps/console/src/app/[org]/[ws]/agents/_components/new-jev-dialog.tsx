'use client';

// "New decision agent" (D-256, D-307): the engine it uses (one of those set up in Settings > Model
// providers; today only Jev), then for Jev its name, purpose, the events it listens to, the
// contracts it may call and its rules. No model, prompt or budget. Ticking a high-risk contract
// asks first, as for any agent. The first failure shows where it is; the service checks again
// (the engine, subscriptions and grants too). Another engine adds its own form below the engine.

import type { JevFormOptions } from '@weir/core';
import {
  createJevSchema,
  DECISION_ENGINE_DESCRIPTIONS,
  DECISION_ENGINE_LABELS,
  type DecisionEngineId,
  type JevDetail,
} from '@weir/schemas';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useMemo, useRef, useState } from 'react';
import { createJevAction } from '../../../../../actions/agents';
import {
  checkRulesDraft,
  emptyAction,
  fromRulesDraft,
  type RulesDraft,
  rulesErrorsOf,
} from '../../../../../lib/agents/jev-form';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { JevEventList } from './jev-event-list';
import { JevRulesEditor } from './jev-rules-editor';

export function NewDecisionAgentForm({
  params,
  engines,
  options,
  onDone,
}: {
  params: TenantParams;
  /** The engines set up (D-307); the first is chosen. */
  engines: readonly DecisionEngineId[];
  options: JevFormOptions | undefined;
  onDone: (jev: JevDetail) => void;
}) {
  const [engine, setEngine] = useState<DecisionEngineId>(engines[0] ?? 'jev');
  if (!options) {
    return (
      <div className="grid gap-3" aria-busy="true">
        <DialogHeader>
          <DialogTitle>New decision agent</DialogTitle>
          <DialogDescription>Loading the contracts…</DialogDescription>
        </DialogHeader>
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  const engineField = <EngineField engines={engines} value={engine} onChange={setEngine} />;
  switch (engine) {
    case 'jev':
      return <Form params={params} options={options} engineField={engineField} onDone={onDone} />;
  }
}

/** Which engine decides: a fixed line with one engine set up, a choice with more. */
function EngineField({
  engines,
  value,
  onChange,
}: {
  engines: readonly DecisionEngineId[];
  value: DecisionEngineId;
  onChange: (engine: DecisionEngineId) => void;
}) {
  const id = useId();
  const description = (
    <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
      {DECISION_ENGINE_DESCRIPTIONS[value]}
    </p>
  );
  if (engines.length <= 1) {
    return (
      <div className="grid gap-1">
        <p className="font-medium text-sm">
          Engine: <span className="font-normal">{DECISION_ENGINE_LABELS[value]}</span>
        </p>
        {description}
      </div>
    );
  }
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={`${id}-engine`}>Engine</Label>
      <Select value={value} onValueChange={(next) => onChange(next as DecisionEngineId)}>
        <SelectTrigger id={`${id}-engine`} className="w-full" aria-describedby={`${id}-hint`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {engines.map((engine) => (
            <SelectItem key={engine} value={engine}>
              {DECISION_ENGINE_LABELS[engine]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {description}
    </div>
  );
}

type Errors = Record<string, string>;

/** Top-level errors (`name`, `subscribes`, `contractIds`) and the rules' own (`rules.*`). */
function splitErrors(fieldErrors: Errors): { top: Errors; rules: Errors } {
  const top: Errors = {};
  for (const [path, message] of Object.entries(fieldErrors)) {
    if (path.startsWith('rules.')) continue;
    const key = path.split('.')[0] ?? path;
    if (!(key in top)) top[key] = message;
  }
  return { top, rules: rulesErrorsOf(fieldErrors) };
}

function Form({
  params,
  options,
  engineField,
  onDone,
}: {
  params: TenantParams;
  options: JevFormOptions;
  engineField: ReactNode;
  onDone: (jev: JevDetail) => void;
}) {
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [subscribes, setSubscribes] = useState<string[]>([]);
  const [contractIds, setContractIds] = useState<string[]>([]);
  const [rules, setRules] = useState<RulesDraft>({ rules: [], otherwise: emptyAction('nothing') });
  const [errors, setErrors] = useState<Errors>({});
  const [rulesErrors, setRulesErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRisk, setConfirmRisk] = useState<string[] | null>(null);

  const grantable = options.contracts.filter((c) => c.status === 'active');
  const granted = useMemo(
    () => options.contracts.filter((c) => contractIds.includes(c.id)),
    [options.contracts, contractIds],
  );

  const input = () => ({
    name,
    purpose,
    subscribes,
    contractIds,
    rules: fromRulesDraft(rules),
  });

  const show = (top: Errors, ruleErrors: Errors) => {
    setErrors(top);
    setRulesErrors(ruleErrors);
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });
  };

  /** The service's schema, client side: true when the input can be sent. */
  const check = (): boolean => {
    const checked = checkRulesDraft(rules);
    const parsed = createJevSchema.safeParse(input());
    const fieldErrors: Errors = {};
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const path = issue.path.map(String).join('.');
        if (!(path in fieldErrors)) fieldErrors[path] = issue.message;
      }
    }
    const { top } = splitErrors(fieldErrors);
    const ruleErrors = checked.ok ? {} : checked.errors;
    if (Object.keys(top).length > 0 || Object.keys(ruleErrors).length > 0) {
      show(top, ruleErrors);
      return false;
    }
    return true;
  };

  async function create(confirmHighRisk: boolean) {
    setBusy(true);
    setFormError(null);
    const saved = await createJevAction(params, {
      ...input(),
      ...(confirmHighRisk ? { confirmHighRisk: true } : {}),
    });
    setBusy(false);
    setConfirmRisk(null);
    if (saved.ok) {
      onDone(saved.value);
      return;
    }
    const { top, rules: ruleErrors } = splitErrors(saved.fieldErrors ?? {});
    if (saved.code === 'conflict' && !top.name && /name/i.test(saved.error)) top.name = saved.error;
    if (Object.keys(top).length > 0 || Object.keys(ruleErrors).length > 0) show(top, ruleErrors);
    else setFormError(saved.error);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !check()) return;
    const risky = granted.filter((c) => c.risk === 'high').map((c) => c.name);
    if (risky.length > 0) {
      setConfirmRisk(risky);
      return;
    }
    void create(false);
  }

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New decision agent</DialogTitle>
        <DialogDescription>
          A decision agent follows the rules you write. It uses no model, so it costs nothing to
          run. The first rule that matches an event decides what it does.
        </DialogDescription>
      </DialogHeader>

      {engineField}

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input
          id={`${id}-name`}
          autoFocus
          maxLength={80}
          placeholder="e.g. Front desk rules"
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? `${id}-name-error` : undefined}
        />
        <FieldError id={`${id}-name-error`} message={errors.name} />
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-purpose`}>Purpose</Label>
        <Textarea
          id={`${id}-purpose`}
          rows={2}
          maxLength={500}
          placeholder="What this decision agent is for, in one or two sentences"
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
          aria-invalid={errors.purpose ? true : undefined}
          aria-describedby={errors.purpose ? `${id}-purpose-error` : undefined}
        />
        <FieldError id={`${id}-purpose-error`} message={errors.purpose} />
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-events`}>Listens to</Label>
        <JevEventList
          id={`${id}-events`}
          value={subscribes}
          onChange={setSubscribes}
          error={errors.subscribes}
        />
      </div>

      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-2 font-medium text-sm">Contracts it may call</legend>
        {grantable.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No contracts in this workspace yet.</p>
        ) : (
          <div className="grid max-h-40 grid-cols-1 gap-1 overflow-y-auto rounded-md border p-2">
            {grantable.map((contract) => {
              const checkboxId = `${id}-ctr-${contract.id}`;
              return (
                <div
                  key={contract.id}
                  className="flex min-w-0 items-center gap-2.5 rounded-sm px-1 py-1"
                >
                  <Checkbox
                    id={checkboxId}
                    checked={contractIds.includes(contract.id)}
                    onCheckedChange={(checked) =>
                      setContractIds((ids) =>
                        checked === true
                          ? [...ids, contract.id]
                          : ids.filter((x) => x !== contract.id),
                      )
                    }
                  />
                  <Label htmlFor={checkboxId} className="min-w-0 flex-1 font-normal">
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
        <FieldError id={`${id}-contracts-error`} message={errors.contractIds} />
      </fieldset>

      <section aria-labelledby={`${id}-rules`} className="grid gap-2">
        <h3 id={`${id}-rules`} className="font-medium text-sm">
          Rules
        </h3>
        <JevRulesEditor
          value={rules}
          onChange={(next) => {
            setRules(next);
            setRulesErrors({});
          }}
          subscribes={subscribes}
          granted={granted}
          contracts={options.contracts}
          errors={rulesErrors}
        />
      </section>

      {formError ? <FieldError id={`${id}-form-error`} message={formError} /> : null}

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={busy}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={busy} aria-disabled={busy}>
          {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          Create decision agent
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
