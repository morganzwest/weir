'use client';

// "New contract" and "New version of {name}" (prototype agents-pages §4, SPEC FR-30, FR-31, D-20,
// D-115, D-119, D-308). Three numbered sections in plain words: what it does (title, then the name
// made from it, read-only for a new version, and when an agent should use it), what the agent must
// provide (the field table) and how careful to be (risk cards, and whether a person approves each
// call). A "What agents see" column beside the form stays in view while the form scrolls; the
// header and footer (with the change note of a version) stay put. The dialog validates with the
// service's own zod schemas, shows errors under their fields and focuses the first one. Lowering a
// high-risk contract asks first (agents#18).

import type { ContractDetail, ContractRisk } from '@weir/schemas';
import {
  CONTRACT_APPROVAL_NONE,
  CONTRACT_APPROVAL_PERSON,
  CONTRACT_RISK_LABELS,
  CONTRACT_RISKS,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  RadioGroup,
  RadioGroupCard,
  Textarea,
} from '@weir/ui';
import { CircleX, Lightbulb, Loader2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react';
import {
  type ContractsActionResult,
  createContractAction,
  publishContractVersionAction,
} from '../../../../../actions/contracts';
import { describeField, nameFromTitle } from '../../../../../lib/contracts/dialog-model';
import {
  appendRow,
  type ContractFormValues,
  dropRow,
  errorsFromIssues,
  type FieldRow,
  type FormErrors,
  initialCreateValues,
  initialVersionValues,
  newFieldRow,
  patchRow,
  submittedRowPaths,
  validateCreate,
  validateVersion,
} from '../../../../../lib/contracts/form';
import type { TenantParams } from '../../../../../server/tenant-context';
import { useReturnFocus } from '../../events/use-return-focus';
import { ConfirmDialog } from './confirm-dialog';
import { FieldBuilder } from './field-builder';
import { FieldError } from './field-error';

/** `initial` prefills a new contract, for example from a setup guide template (R4, D-210). */
export type ContractDialogMode =
  | { kind: 'create'; initial?: (makeKey: () => string) => Partial<ContractFormValues> }
  | { kind: 'version'; contract: ContractDetail };

export function ContractDialog({
  open,
  onOpenChange,
  params,
  mode,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  mode: ContractDialogMode;
  onDone: (contract: ContractDetail) => void;
}) {
  const restoreFocus = useReturnFocus(open);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={restoreFocus}
        size="wide"
        // Header, body and footer: only the body scrolls (D-308).
        className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[1040px]"
      >
        {/* Mounted per opening, so each opening starts from fresh values. */}
        {open ? (
          <ContractForm
            params={params}
            mode={mode}
            onDone={(contract) => {
              onOpenChange(false);
              onDone(contract);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ContractForm({
  params,
  mode,
  onDone,
}: {
  params: TenantParams;
  mode: ContractDialogMode;
  onDone: (contract: ContractDetail) => void;
}) {
  const id = useId();
  const counter = useRef(0);
  const makeKey = () => {
    counter.current += 1;
    return `f${counter.current}`;
  };
  const [values, setValues] = useState<ContractFormValues>(() =>
    mode.kind === 'create'
      ? { ...initialCreateValues(makeKey), ...mode.initial?.(makeKey) }
      : initialVersionValues(mode.contract, makeKey),
  );
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState(false);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [confirmDowngrade, setConfirmDowngrade] = useState(false);
  // A new contract's name follows its title until the name is typed in (or came prefilled).
  const [nameEdited, setNameEdited] = useState(() => values.name.trim() !== '');
  const formRef = useRef<HTMLFormElement>(null);

  const version = mode.kind === 'version' ? mode.contract.currentVersion + 1 : 1;
  const ids = {
    form: `${id}-form`,
    name: `${id}-name`,
    nameHint: `${id}-name-hint`,
    nameError: `${id}-name-error`,
    title: `${id}-title`,
    titleError: `${id}-title-error`,
    description: `${id}-description`,
    descriptionError: `${id}-description-error`,
    descriptionHint: `${id}-description-hint`,
    risk: `${id}-risk`,
    approval: `${id}-approval`,
    approvalNeeded: `${id}-approval-needed`,
    approvalHint: `${id}-approval-hint`,
    approvalError: `${id}-approval-error`,
    note: `${id}-note`,
    noteError: `${id}-note-error`,
  };

  const set = (patch: Partial<ContractFormValues>) => setValues((v) => ({ ...v, ...patch }));
  const setRow = (key: string, patch: Partial<FieldRow>) =>
    setValues((v) => ({ ...v, rows: patchRow(v.rows, key, patch) }));
  const addRow = (parent: string | null) => {
    const key = makeKey();
    setValues((v) => ({ ...v, rows: appendRow(v.rows, parent, newFieldRow(key)) }));
    setFocusKey(key);
  };
  const removeRow = (key: string) => setValues((v) => ({ ...v, rows: dropRow(v.rows, key) }));

  const focusFirstInvalid = () =>
    requestAnimationFrame(() => {
      // The change note sits in the footer, outside the form, so look across the dialog.
      const scope = formRef.current?.closest('[role="dialog"]') ?? formRef.current;
      scope?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });

  const showErrors = (next: FormErrors) => {
    setErrors(next);
    focusFirstInvalid();
  };

  async function send(confirmRiskDowngrade: boolean) {
    const result =
      mode.kind === 'create'
        ? validateCreate(values)
        : validateVersion(values, mode.contract.currentVersion, { confirmRiskDowngrade });
    if (!result.ok) {
      showErrors(result.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    const response: ContractsActionResult<ContractDetail> =
      mode.kind === 'create'
        ? await createContractAction(params, result.input)
        : await publishContractVersionAction(params, mode.contract.id, result.input);
    setBusy(false);
    if (response.ok) {
      onDone(response.value);
      return;
    }
    const next = errorsFromIssues(response.fieldErrors ?? {}, submittedRowPaths(values.rows));
    // A taken name is a conflict without a path; it belongs under the name.
    if (response.code === 'conflict' && mode.kind === 'create' && /name/i.test(response.error)) {
      next.name = response.error;
    } else if (Object.keys(next).length === 0) {
      next.form = response.error;
    }
    showErrors(next);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (mode.kind === 'version' && mode.contract.risk === 'high' && values.risk !== 'high') {
      setConfirmDowngrade(true);
      return;
    }
    void send(false);
  }

  const approvalNeeded = values.approvalPolicy.trim() !== CONTRACT_APPROVAL_NONE;

  return (
    <>
      <div className="border-b px-6 pt-5 pb-4">
        <DialogHeader>
          <DialogTitle>
            {mode.kind === 'create' ? 'New contract' : `New version of ${mode.contract.name}`}
          </DialogTitle>
          <DialogDescription>
            {mode.kind === 'create'
              ? 'A contract is the only way an agent can make something happen: what it may do, and exactly what it must provide.'
              : `Publishes v${version}. Callers using fields you remove will be refused by the gateway.`}
          </DialogDescription>
        </DialogHeader>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_300px] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden">
        <form
          id={ids.form}
          ref={formRef}
          onSubmit={submit}
          noValidate
          className="flex min-w-0 flex-col gap-6 px-6 py-5 lg:overflow-y-auto"
        >
          {errors.form ? (
            <Alert variant="danger">
              <CircleX aria-hidden="true" />
              <AlertDescription>{errors.form}</AlertDescription>
            </Alert>
          ) : null}
          <section aria-labelledby={`${id}-about`} className="flex flex-col gap-3.5">
            <SectionHeading id={`${id}-about`} step={1}>
              What it does
            </SectionHeading>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={ids.title}>Title</Label>
              <Input
                id={ids.title}
                // The title comes first: a new contract's name is made from it (D-308).
                autoFocus
                placeholder="Request late check-out"
                value={values.title}
                maxLength={120}
                onChange={(e) => {
                  const title = e.target.value;
                  set(
                    mode.kind === 'create' && !nameEdited
                      ? { title, name: nameFromTitle(title) }
                      : { title },
                  );
                }}
                aria-invalid={errors.title ? true : undefined}
                aria-describedby={errors.title ? ids.titleError : undefined}
              />
              <FieldError id={ids.titleError} message={errors.title} />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={ids.name}>Name</Label>
              <Input
                id={ids.name}
                // Read-only in version mode: muted, no caret, still focusable so it can be copied.
                className="font-mono text-[13px] read-only:cursor-default read-only:bg-muted read-only:caret-transparent read-only:shadow-none sm:max-w-[360px]"
                placeholder="guest.checkout.request_late"
                value={values.name}
                readOnly={mode.kind === 'version'}
                maxLength={200}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => {
                  setNameEdited(true);
                  set({ name: e.target.value });
                }}
                aria-invalid={errors.name ? true : undefined}
                aria-describedby={errors.name ? `${ids.nameError} ${ids.nameHint}` : ids.nameHint}
              />
              <FieldError id={ids.nameError} message={errors.name} />
              <p id={ids.nameHint} className="text-[13px] text-muted-foreground">
                {mode.kind === 'create'
                  ? 'Made from the title, and you can change it. Lower case and dot separated; permanent once created.'
                  : 'Names are permanent; publish a new version to change the schema.'}
              </p>
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <Label htmlFor={ids.description}>When should an agent use it?</Label>
                <span className="text-muted-foreground text-xs tabular-nums" aria-hidden="true">
                  {values.description.length.toLocaleString('en-GB')} / 1,000
                </span>
              </div>
              <Textarea
                id={ids.description}
                rows={3}
                placeholder="Use when a guest asks to leave after 11:00. Not for early check-in or room changes."
                value={values.description}
                maxLength={1000}
                onChange={(e) => set({ description: e.target.value })}
                aria-invalid={errors.description ? true : undefined}
                aria-describedby={
                  errors.description
                    ? `${ids.descriptionError} ${ids.descriptionHint}`
                    : ids.descriptionHint
                }
              />
              <FieldError id={ids.descriptionError} message={errors.description} />
              <p id={ids.descriptionHint} className="text-[13px] text-muted-foreground">
                Agents read this to choose the contract. Say when to use it, and when not to.
              </p>
            </div>
          </section>

          <section aria-labelledby={`${id}-fields`} className="flex flex-col gap-3">
            <SectionHeading
              id={`${id}-fields`}
              step={2}
              aside={`${values.rows.length} ${values.rows.length === 1 ? 'field' : 'fields'}`}
            >
              What the agent must provide
            </SectionHeading>
            <FieldBuilder
              idPrefix={id}
              rows={values.rows}
              errors={errors}
              focusKey={focusKey}
              onChange={setRow}
              onAdd={addRow}
              onRemove={removeRow}
            />
          </section>

          <section aria-labelledby={`${id}-care`} className="flex flex-col gap-3">
            <SectionHeading id={`${id}-care`} step={3}>
              How careful to be
            </SectionHeading>
            <div className="flex flex-col gap-1.5">
              <span id={ids.risk} className="font-medium text-sm">
                Risk tier
              </span>
              <RadioGroup
                aria-labelledby={ids.risk}
                value={values.risk}
                onValueChange={(value) => set({ risk: value as ContractRisk })}
                className="grid gap-2 sm:grid-cols-3"
              >
                {CONTRACT_RISKS.map((risk) => (
                  <RadioGroupCard key={risk} value={risk} className="flex-col gap-0.5 px-3 py-2.5">
                    <span className="font-semibold">{CONTRACT_RISK_LABELS[risk]}</span>
                    <span className="text-[13px] text-muted-foreground leading-snug">
                      {RISK_HINTS[risk]}
                    </span>
                  </RadioGroupCard>
                ))}
              </RadioGroup>
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-start gap-2.5">
                <Checkbox
                  id={ids.approvalNeeded}
                  className="mt-0.5"
                  checked={approvalNeeded}
                  onCheckedChange={(checked) =>
                    set({
                      approvalPolicy:
                        checked === true ? CONTRACT_APPROVAL_PERSON : CONTRACT_APPROVAL_NONE,
                    })
                  }
                  aria-describedby={ids.approvalHint}
                />
                <div className="flex flex-col gap-0.5">
                  <Label htmlFor={ids.approvalNeeded} className="cursor-pointer">
                    A person must approve each call
                  </Label>
                  <p id={ids.approvalHint} className="text-[13px] text-muted-foreground">
                    Use it in a flow with a Human approval step.
                  </p>
                </div>
              </div>
              {approvalNeeded ? (
                <div className="flex min-w-0 flex-col gap-1.5 pl-6.5">
                  <Label htmlFor={ids.approval} className="font-normal text-[13px]">
                    Approval policy
                  </Label>
                  <Input
                    id={ids.approval}
                    className="sm:max-w-[420px]"
                    value={values.approvalPolicy}
                    maxLength={200}
                    onChange={(e) => set({ approvalPolicy: e.target.value })}
                    aria-invalid={errors.approvalPolicy ? true : undefined}
                    aria-describedby={errors.approvalPolicy ? ids.approvalError : undefined}
                  />
                  <FieldError id={ids.approvalError} message={errors.approvalPolicy} />
                </div>
              ) : null}
            </div>
          </section>
        </form>
        <ContractPreview values={values} />
      </div>
      <div className="flex flex-col gap-3 border-t px-6 py-3 sm:flex-row sm:items-end sm:justify-between">
        {mode.kind === 'version' ? (
          <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:max-w-[420px]">
            <Label htmlFor={ids.note}>Change note</Label>
            <Input
              id={ids.note}
              form={ids.form}
              placeholder="What changed in this version"
              value={values.note}
              maxLength={500}
              onChange={(e) => set({ note: e.target.value })}
              aria-invalid={errors.note ? true : undefined}
              aria-describedby={errors.note ? ids.noteError : undefined}
            />
            <FieldError id={ids.noteError} message={errors.note} />
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            Creates v1. You can publish new versions later.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" form={ids.form} disabled={busy} aria-disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {mode.kind === 'create' ? 'Create contract' : `Publish v${version}`}
          </Button>
        </div>
      </div>
      {mode.kind === 'version' ? (
        <ConfirmDialog
          open={confirmDowngrade}
          onOpenChange={setConfirmDowngrade}
          busy={busy}
          title="Lower the risk tier?"
          description={
            <>
              <code className="font-mono">{mode.contract.name}</code> is high risk today. Agents and
              API keys keep the access they have, new grants no longer ask for confirmation, and its
              flows may no longer need a human approval step.
            </>
          }
          confirm="Lower risk"
          destructive
          onConfirm={() => {
            setConfirmDowngrade(false);
            void send(true);
          }}
        />
      ) : null}
    </>
  );
}

const RISK_HINTS: Record<ContractRisk, string> = {
  low: 'Reads, or small changes that are easy to undo.',
  medium: 'Changes something, such as a booking, or sends a message.',
  high: 'Money, access or anything hard to undo. Granting it needs confirmation.',
};

function SectionHeading({
  id,
  step,
  aside,
  children,
}: {
  id: string;
  step: number;
  aside?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <h3 id={id} className="flex items-baseline gap-2 font-semibold text-[15px]">
        <span
          aria-hidden="true"
          className="inline-flex size-5 items-center justify-center rounded-full bg-muted font-medium text-muted-foreground text-xs"
        >
          {step}
        </span>
        {children}
      </h3>
      {aside ? <span className="text-muted-foreground text-xs">{aside}</span> : null}
    </div>
  );
}

function PreviewFields({ rows }: { rows: ContractFormValues['rows'] }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {rows.map((row) => (
        <li key={row.key} className="min-w-0 text-[12.5px] leading-snug">
          <span className="break-all font-mono">
            {row.name.trim() || <span className="text-muted-foreground">unnamed</span>}
          </span>{' '}
          <span className="text-muted-foreground">{describeField(row)}</span>
          {row.children.length > 0 ? (
            <div className="mt-1.5 border-l-2 pl-2.5">
              <PreviewFields rows={row.children} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * "What agents see": the contract as an agent reads it, updated as the form changes. Beside the
 * form on wide screens, in its own column, so it stays in view while the form scrolls; below the
 * form on narrow ones.
 */
function ContractPreview({ values }: { values: ContractFormValues }) {
  const description = values.description.trim();
  const saysWhenNot = /\bnot\b/i.test(description);
  return (
    <aside
      aria-label="What agents see"
      className="flex flex-col gap-3 border-t bg-muted/40 px-5 py-5 lg:overflow-y-auto lg:border-t-0 lg:border-l"
    >
      <h3 className="font-semibold text-muted-foreground text-xs uppercase tracking-wide">
        What agents see
      </h3>
      <div className="flex flex-col gap-1 rounded-[14px] border bg-card p-3.5 text-[13px]">
        <span className="break-all font-mono text-xs">
          {values.name.trim() || <span className="text-muted-foreground">name.not_set</span>}
        </span>
        <span className="font-semibold">
          {values.title.trim() || <span className="text-muted-foreground">No title yet</span>}
        </span>
        <p className="whitespace-pre-line text-muted-foreground leading-snug">
          {description || 'No description yet. Agents need one to know when to use it.'}
        </p>
        <div className="my-2 border-t" />
        {values.rows.length > 0 ? (
          <PreviewFields rows={values.rows} />
        ) : (
          <p className="text-muted-foreground text-xs">No fields, so it takes nothing.</p>
        )}
        <div className="my-2 border-t" />
        <p className="text-muted-foreground text-xs">
          {CONTRACT_RISK_LABELS[values.risk]} risk ·{' '}
          {values.approvalPolicy.trim() === CONTRACT_APPROVAL_NONE
            ? 'No approval'
            : 'A person approves each call'}
        </p>
      </div>
      {description && !saysWhenNot ? (
        <p className="flex gap-2 rounded-[10px] bg-warning-bg px-3 py-2 text-[12.5px] text-warning leading-snug">
          <Lightbulb aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          Tip: also say when not to use it. Agents choose contracts from this text.
        </p>
      ) : null}
    </aside>
  );
}
