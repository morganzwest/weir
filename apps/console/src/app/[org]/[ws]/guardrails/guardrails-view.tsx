'use client';

// The Guardrails page (T6.1, SPEC FR-100..104, prototype gov-pages §2, D-144): the Policies form
// (validation, a confirm before turning loop detection off, `policy.updated` on save), the Agent
// budgets card with the budget dialog, the Recent interventions card (both live over the ledger
// topic) and "Simulate a runaway loop" for admins.

import { useQuery } from '@tanstack/react-query';
import type { AgentListRow, Interventions, PolicySnapshot } from '@weir/core';
import {
  APPROVAL_TIER_LABELS,
  APPROVAL_TIERS,
  type ApprovalTier,
  changedPolicyKeys,
  EVENT_SHEET_PARAM,
  formatPence,
  GUARDRAILS_COPY,
  type PolicySettings,
  turnsLoopDetectionOff,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  toast,
} from '@weir/ui';
import { Loader2, Repeat, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  type GuardrailsActionResult,
  guardrailsSideAction,
  saveAgentBudgetAction,
  savePoliciesAction,
  simulateLoopAction,
} from '../../../../actions/guardrails';
import { Ago } from '../../../../components/ago';
import { useLiveTopic } from '../../../../components/live/live-provider';
import {
  changesSide,
  type FormErrors,
  formOf,
  type PolicyFormValues,
  penceOf,
  settingsOf,
} from '../../../../lib/guardrails/form';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';
import { SpendBar, spendAmount } from '../agents/_components/spend-bar';
import { CardHead } from '../contracts/_components/card-head';
import { ConfirmDialog } from '../contracts/_components/confirm-dialog';
import { FieldError } from '../contracts/_components/field-error';
import { useReturnFocus } from '../events/use-return-focus';

interface Side {
  budgets: AgentListRow[];
  interventions: Interventions;
}

function unwrap<T>(result: GuardrailsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export function GuardrailsView({
  params,
  base,
  workspaceId,
  canEditPolicies,
  canEditBudgets,
  initialPolicy,
  initialSide,
  timeZone,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  canEditPolicies: boolean;
  canEditBudgets: boolean;
  initialPolicy: PolicySnapshot;
  initialSide: Side;
  /** The organisation's time zone, for the full time on hover. */
  timeZone: string;
}) {
  const router = useRouter();
  const side = useQuery({
    queryKey: ['ws', workspaceId, 'guardrails', 'side'],
    queryFn: async () => unwrap(await guardrailsSideAction(params)),
    initialData: initialSide,
  });
  const refetch = side.refetch;
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  useLiveTopic('ledger', undefined, {
    invalidate: false,
    onSignal: (signal) => {
      if (!changesSide(signal) || timer.current !== null) return;
      timer.current = window.setTimeout(() => {
        timer.current = null;
        void refetch();
      }, 1_000);
    },
  });

  const eventHref = (id: string) => `${base}/events?${EVENT_SHEET_PARAM}=${encodeURIComponent(id)}`;

  const [simulating, setSimulating] = useState(false);
  const simulate = async () => {
    setSimulating(true);
    const result = await simulateLoopAction(params);
    setSimulating(false);
    if (!result.ok) {
      toast.error('Could not run the simulation', { description: result.error });
      return;
    }
    const { blocked, reason, lastEventId } = result.value;
    const action = { label: 'Trace', onClick: () => router.push(eventHref(lastEventId)) };
    if (blocked) {
      toast.success(GUARDRAILS_COPY.loopStopped, { description: reason ?? undefined, action });
    } else {
      toast.warning(GUARDRAILS_COPY.loopNotStopped, {
        description: GUARDRAILS_COPY.loopNotStoppedDetail,
        action,
      });
    }
    void refetch();
  };

  return (
    <>
      <PageHeader
        title={GUARDRAILS_COPY.title}
        description={GUARDRAILS_COPY.description}
        actions={
          canEditPolicies ? (
            <Button variant="outline" onClick={simulate} disabled={simulating}>
              {simulating ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Repeat aria-hidden="true" />
              )}
              {GUARDRAILS_COPY.simulate}
            </Button>
          ) : undefined
        }
      />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
        <PoliciesCard
          params={params}
          canEdit={canEditPolicies}
          initial={initialPolicy}
          timeZone={timeZone}
        />
        <div className="grid gap-4">
          <BudgetsCard
            params={params}
            base={base}
            canEdit={canEditBudgets}
            budgets={side.data.budgets}
            onSaved={() => void refetch()}
          />
          <InterventionsCard
            interventions={side.data.interventions}
            eventHref={eventHref}
            timeZone={timeZone}
          />
        </div>
      </div>
    </>
  );
}

function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? (
        <p id={`${id}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      ) : null}
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}

const NUMBER_FIELDS = [
  {
    key: 'maxHops',
    label: 'Max hops per chain',
    hint: 'Message → contract → flow → reply is 4 hops',
  },
  { key: 'maxAgents', label: 'Max agents in one chain' },
  { key: 'runTokenBudget', label: 'Token budget per run', step: 1000 },
  { key: 'rateLimit', label: 'Events per minute (rate limit)' },
  {
    key: 'sourceRateLimit',
    label: 'Events per minute per source',
    hint: 'For each API key, agent or webhook',
  },
  { key: 'idemWindowMin', label: 'Idempotency window (minutes)' },
] as const;

function PoliciesCard({
  params,
  canEdit,
  initial,
  timeZone,
}: {
  params: TenantParams;
  canEdit: boolean;
  initial: PolicySnapshot;
  timeZone: string;
}) {
  const uid = useId();
  const id = (key: string) => `${uid}-${key}`;
  const [snapshot, setSnapshot] = useState(initial);
  const [values, setValues] = useState<PolicyFormValues>(() => formOf(initial.settings));
  const [errors, setErrors] = useState<FormErrors>({});
  const [confirming, setConfirming] = useState<PolicySettings | null>(null);
  const [saving, setSaving] = useState(false);
  const now = useNow(true, 30_000);

  const set = <K extends keyof PolicyFormValues>(key: K, value: PolicyFormValues[K]) =>
    setValues((current) => ({ ...current, [key]: value }));

  const save = async (settings: PolicySettings, confirm: boolean) => {
    setSaving(true);
    const result = await savePoliciesAction(params, {
      expectedUpdatedAt: snapshot.updatedAt,
      settings,
      ...(confirm ? { confirmLoopDetectOff: true } : {}),
    });
    setSaving(false);
    setConfirming(null);
    if (!result.ok) {
      if (result.fieldErrors) setErrors(result.fieldErrors as FormErrors);
      toast.error('Could not save the policies', { description: result.error });
      return;
    }
    const { changed, policy } = result.value;
    setSnapshot(policy);
    setValues(formOf(policy.settings));
    setErrors({});
    toast.success(GUARDRAILS_COPY.saved, {
      description: GUARDRAILS_COPY.savedDetail(changed.length),
    });
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = settingsOf(values);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      const first = Object.keys(parsed.errors)[0];
      if (first) document.getElementById(id(first))?.focus();
      return;
    }
    setErrors({});
    if (changedPolicyKeys(snapshot.settings, parsed.settings).length === 0) {
      toast.info(GUARDRAILS_COPY.noChanges);
      return;
    }
    if (turnsLoopDetectionOff(snapshot.settings, parsed.settings)) {
      setConfirming(parsed.settings);
      return;
    }
    void save(parsed.settings, false);
  };

  const described = (key: string, hint = false) =>
    [hint ? `${id(key)}-hint` : null, errors[key as keyof FormErrors] ? `${id(key)}-error` : null]
      .filter(Boolean)
      .join(' ') || undefined;

  const disabled = !canEdit || saving;
  const last = snapshot.lastChange;

  return (
    <Card>
      <CardHead
        title="Policies"
        description={
          last ? (
            <span suppressHydrationWarning>
              Last changed by {last.by}, <Ago iso={last.at} now={now} timeZone={timeZone} />
            </span>
          ) : (
            'Workspace defaults, not changed yet'
          )
        }
      />
      <form onSubmit={onSubmit} noValidate aria-label="Policies">
        <CardContent className="grid gap-5">
          {!canEdit ? (
            <p className="text-muted-foreground text-sm">
              Only owners and admins can change guardrail policies.
            </p>
          ) : null}
          <SwitchRow
            id={id('loopDetect')}
            label="Loop detection"
            hint="Refuse events whose causation chain is longer than the hop limit"
            checked={values.loopDetect}
            disabled={disabled}
            onChange={(checked) => set('loopDetect', checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            {NUMBER_FIELDS.map((field) => (
              <Field
                key={field.key}
                id={id(field.key)}
                label={field.label}
                hint={'hint' in field ? field.hint : undefined}
                error={errors[field.key]}
              >
                <Input
                  id={id(field.key)}
                  type="number"
                  inputMode="numeric"
                  step={'step' in field ? field.step : 1}
                  value={values[field.key]}
                  disabled={disabled}
                  onChange={(e) => set(field.key, e.target.value)}
                  aria-invalid={errors[field.key] ? true : undefined}
                  aria-describedby={described(field.key, 'hint' in field)}
                />
              </Field>
            ))}
            <Field id={id('approvalTier')} label="Flows need human approval for">
              <Select
                value={values.approvalTier}
                disabled={disabled}
                onValueChange={(value) => set('approvalTier', value as ApprovalTier)}
              >
                <SelectTrigger id={id('approvalTier')} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {APPROVAL_TIERS.map((tier) => (
                    <SelectItem key={tier} value={tier}>
                      {APPROVAL_TIER_LABELS[tier]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <SwitchRow
            id={id('redactPii')}
            label="Redact personal data in prompts"
            hint="Masked before text reaches a model provider; unmasked only inside your tenant"
            checked={values.redactPii}
            disabled={disabled}
            onChange={(checked) => set('redactPii', checked)}
          />
          <Field
            id={id('piiFields')}
            label="Fields treated as personal data"
            hint="Comma-separated field names"
            error={errors.piiFields}
          >
            <Input
              id={id('piiFields')}
              className="font-mono"
              value={values.piiFields}
              disabled={disabled}
              onChange={(e) => set('piiFields', e.target.value)}
              aria-invalid={errors.piiFields ? true : undefined}
              aria-describedby={described('piiFields', true)}
            />
          </Field>
          <SwitchRow
            id={id('piiDetect')}
            label="Detect personal data in free text"
            hint="Also masks names, addresses, postcodes, dates of birth, passport, ID and card numbers and IBANs found in messages, knowledge and tool results. Detected inside Weir, only while redaction is on."
            checked={values.piiDetect}
            disabled={disabled}
            onChange={(checked) => set('piiDetect', checked)}
          />
        </CardContent>
        {canEdit ? (
          <CardFooter className="mt-5 justify-end gap-2 border-t pt-4">
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setValues(formOf(snapshot.settings));
                setErrors({});
              }}
            >
              Reset
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Save policies
            </Button>
          </CardFooter>
        ) : null}
      </form>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        busy={saving}
        title={GUARDRAILS_COPY.confirmOffTitle}
        description={GUARDRAILS_COPY.confirmOffBody}
        confirm={GUARDRAILS_COPY.confirmOffAction}
        destructive
        onConfirm={() => {
          if (confirming) void save(confirming, true);
        }}
      />
    </Card>
  );
}

function SwitchRow({
  id,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="grid gap-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      </div>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-describedby={`${id}-hint`}
      />
    </div>
  );
}

function BudgetsCard({
  params,
  base,
  canEdit,
  budgets,
  onSaved,
}: {
  params: TenantParams;
  base: string;
  canEdit: boolean;
  budgets: AgentListRow[];
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState<AgentListRow | null>(null);
  return (
    <Card>
      <CardHead
        title="Agent budgets"
        description="At 100% the gateway refuses that agent’s contract calls"
      />
      <CardContent>
        {budgets.length === 0 ? (
          <p className="text-muted-foreground text-sm">{GUARDRAILS_COPY.budgetsEmpty}</p>
        ) : (
          <ul aria-label="Agent budgets" className="grid gap-3.5">
            {budgets.map((agent) => (
              <li key={agent.id} className="grid gap-1.5" data-agent-id={agent.id}>
                <div className="flex items-center justify-between gap-3 text-sm">
                  <Link
                    href={`${base}/agents/${encodeURIComponent(agent.id)}`}
                    className="truncate font-medium text-agent hover:underline"
                  >
                    {agent.name}
                  </Link>
                  <span className="flex-none text-muted-foreground tabular-nums">
                    {spendAmount(agent.usage.spendTodayMicroPence)} /{' '}
                    {canEdit ? (
                      <button
                        type="button"
                        className="rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setEditing(agent)}
                      >
                        {formatPence(agent.dailyBudgetPence)}
                        <span className="sr-only">, edit budget for {agent.name}</span>
                      </button>
                    ) : (
                      <span className="text-foreground">{formatPence(agent.dailyBudgetPence)}</span>
                    )}
                  </span>
                </div>
                <SpendBar
                  label={`Spend today for ${agent.name}`}
                  spentMicroPence={agent.usage.spendTodayMicroPence}
                  budgetPence={agent.dailyBudgetPence}
                />
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      {canEdit ? (
        <BudgetDialog
          params={params}
          agent={editing}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
        />
      ) : null}
    </Card>
  );
}

function BudgetDialog({
  params,
  agent,
  onClose,
  onSaved,
}: {
  params: TenantParams;
  agent: AgentListRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const fieldId = useId();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const restoreFocus = useReturnFocus(agent !== null);
  // Keeps the last agent on screen while the dialog animates closed (title and spend stay put).
  const last = useRef<AgentListRow | null>(agent);
  if (agent) last.current = agent;
  const shown = agent ?? last.current;
  useEffect(() => {
    if (agent) {
      setValue((agent.dailyBudgetPence / 100).toFixed(2));
      setError(undefined);
    }
  }, [agent]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!agent) return;
    const pence = penceOf(value);
    if (pence === null || pence < 100) {
      setError('Budget must be at least £1.');
      return;
    }
    setSaving(true);
    const result = await saveAgentBudgetAction(params, agent.id, { dailyBudgetPence: pence });
    setSaving(false);
    if (!result.ok) {
      setError(result.fieldErrors?.dailyBudgetPence ?? result.error);
      return;
    }
    toast.success(GUARDRAILS_COPY.budgetSaved, { description: agent.name });
    onSaved();
    onClose();
  };

  return (
    <Dialog open={agent !== null} onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Daily budget for {shown?.name}</DialogTitle>
            <DialogDescription>
              Spent today: {shown ? spendAmount(shown.usage.spendTodayMicroPence) : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={fieldId}>Budget (£ per day)</Label>
            <Input
              id={fieldId}
              type="number"
              inputMode="decimal"
              min={1}
              step={0.01}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${fieldId}-error` : undefined}
            />
            <FieldError id={`${fieldId}-error`} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={saving}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function InterventionsCard({
  interventions,
  eventHref,
  timeZone,
}: {
  interventions: Interventions;
  eventHref: (id: string) => string;
  timeZone: string;
}) {
  const now = useNow(true, 30_000);
  const n = interventions.lastDay;
  return (
    <Card>
      <CardHead title="Recent interventions" description={`${n} in the last 24 hours`} />
      <CardContent>
        {interventions.items.length === 0 ? (
          <p className="text-muted-foreground text-sm">{GUARDRAILS_COPY.interventionsEmpty}</p>
        ) : (
          <ul aria-label="Recent interventions" className="-mx-2 grid gap-0.5">
            {interventions.items.map((item) => (
              <li key={item.id}>
                <Link
                  href={eventHref(item.id)}
                  className="flex items-start gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 flex-none text-danger" />
                  <span className="grid min-w-0 flex-1">
                    <code className="truncate font-mono text-[12.5px]">{item.name}</code>
                    <span className="line-clamp-2 text-muted-foreground text-xs">
                      <span className="sr-only">Blocked: </span>
                      {item.reason}
                    </span>
                  </span>
                  <span
                    className="flex-none text-muted-foreground text-xs"
                    suppressHydrationWarning
                  >
                    <Ago iso={item.ts} now={now} timeZone={timeZone} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
