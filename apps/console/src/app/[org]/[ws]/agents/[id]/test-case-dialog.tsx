'use client';

// Add or edit a test (D-287): the guest's message, how it arrives (channel, guest details, earlier
// messages, extra event data), whether read-only tools may be used, and what the agent should do
// (action, contract, phrases the reply must or must not include, argument checks, a latency
// limit and a plain-language expectation for the judge). Validated here with the service's own
// rules; the service checks again and its field errors land on the same fields.

import type { AgentTestCaseView } from '@weir/core';
import {
  AGENT_TEST_ACTION_LABELS,
  AGENT_TEST_ACTIONS,
  AGENT_TEST_LIMITS,
  type AgentTestAction,
  type AgentTestCase,
  PLAYGROUND_CHANNEL_LABELS,
  PLAYGROUND_CHANNELS,
  type PlaygroundChannel,
} from '@weir/schemas';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from '@weir/ui';
import { Loader2, Plus, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  emptyTestForm,
  TEST_FORM_FIELDS,
  TEST_HISTORY_MAX,
  type TestFormErrors,
  type TestFormField,
  type TestFormValues,
  testFormErrors,
  testFormFromCase,
  testFormToInput,
} from '../../../../../lib/agents/test-form';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

export type SaveTestResult =
  | { ok: true }
  | { ok: false; error: string; fieldErrors?: Readonly<Record<string, string>> | undefined };

export function TestCaseDialog({
  open,
  onOpenChange,
  editing,
  draft = null,
  contracts,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The test being edited; null adds one. */
  editing: AgentTestCaseView | null;
  /** D-320: a new test filled in from elsewhere (a shadowed ticket); keep it stable (memoised). */
  draft?: AgentTestCase | null;
  /** Contracts granted to the agent, for "Calls a contract". */
  contracts: readonly string[];
  onSave: (input: ReturnType<typeof testFormToInput> & { ok: true }) => Promise<SaveTestResult>;
}) {
  const restoreFocus = useReturnFocus(open);
  const formRef = useRef<HTMLFormElement>(null);
  const base = useId();
  const id = (field: string) => `${base}-${field}`;
  const err = (field: TestFormField) => `${base}-${field}-error`;
  const [values, setValues] = useState<TestFormValues>(emptyTestForm);
  const [errors, setErrors] = useState<TestFormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setValues(
      editing?.test
        ? testFormFromCase(editing.test)
        : draft
          ? testFormFromCase(draft)
          : emptyTestForm(),
    );
    setErrors({});
    setFormError(null);
  }, [open, editing, draft]);

  function set<K extends keyof TestFormValues>(key: K, value: TestFormValues[K]) {
    setValues((v) => ({ ...v, [key]: value }));
    if (key !== 'allowReadOnlyTools' && errors[key as TestFormField]) {
      setErrors((e) => ({ ...e, [key]: undefined }));
    }
  }

  function focusFirst(found: TestFormErrors) {
    const first = TEST_FORM_FIELDS.find((f) => found[f]);
    if (!first) return;
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const result = testFormToInput(values);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirst(result.errors);
      return;
    }
    setBusy(true);
    setFormError(null);
    const saved = await onSave(result);
    setBusy(false);
    if (saved.ok) {
      onOpenChange(false);
      return;
    }
    const fieldErrors = testFormErrors(saved.fieldErrors ?? {});
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) focusFirst(fieldErrors);
    else setFormError(saved.error);
  }

  const described = (field: TestFormField, hint?: string) =>
    [hint, errors[field] ? err(field) : null].filter(Boolean).join(' ') || undefined;
  const invalid = (field: TestFormField) => (errors[field] ? true : undefined);
  const contractChoices =
    values.contract && !contracts.includes(values.contract)
      ? [values.contract, ...contracts]
      : contracts;

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="wide" onCloseAutoFocus={restoreFocus}>
        <form ref={formRef} onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.name}` : 'Add a test'}</DialogTitle>
            <DialogDescription>
              Tests run in test mode: no events are published and no replies are sent. Their cost
              counts toward the agent’s daily budget.
            </DialogDescription>
          </DialogHeader>

          <Section title="Conversation">
            <Field label="Name" id={id('name')} field="name" errors={errors} err={err}>
              <Input
                id={id('name')}
                data-field="name"
                maxLength={AGENT_TEST_LIMITS.nameMax}
                value={values.name}
                onChange={(e) => set('name', e.target.value)}
                aria-invalid={invalid('name')}
                aria-describedby={described('name')}
              />
            </Field>
            <Field
              label="Guest message"
              id={id('message')}
              field="message"
              errors={errors}
              err={err}
            >
              <Textarea
                id={id('message')}
                data-field="message"
                rows={3}
                maxLength={AGENT_TEST_LIMITS.messageChars}
                value={values.message}
                onChange={(e) => set('message', e.target.value)}
                aria-invalid={invalid('message')}
                aria-describedby={described('message')}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Channel" id={id('channel')} field="channel" errors={errors} err={err}>
                <Select
                  value={values.channel}
                  onValueChange={(v) => set('channel', v as PlaygroundChannel)}
                >
                  <SelectTrigger id={id('channel')} data-field="channel" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PLAYGROUND_CHANNELS.map((c) => (
                      <SelectItem key={c} value={c}>
                        {PLAYGROUND_CHANNEL_LABELS[c]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {values.channel === 'email' ? (
                <Field
                  label="Subject (optional)"
                  id={id('subject')}
                  field="subject"
                  errors={errors}
                  err={err}
                >
                  <Input
                    id={id('subject')}
                    data-field="subject"
                    value={values.subject}
                    onChange={(e) => set('subject', e.target.value)}
                    aria-invalid={invalid('subject')}
                    aria-describedby={described('subject')}
                  />
                </Field>
              ) : null}
            </div>
            <Field
              label="Pretend it is (optional)"
              id={id('at')}
              field="at"
              errors={errors}
              err={err}
              hint={
                <span id={id('atHint')}>
                  A date and time in your organisation’s time zone, such as a Saturday night to test
                  out-of-hours replies. Leave it empty to use the real time.
                </span>
              }
            >
              <Input
                id={id('at')}
                data-field="at"
                type="datetime-local"
                className="sm:max-w-64"
                value={values.at}
                onChange={(e) => set('at', e.target.value)}
                aria-invalid={invalid('at')}
                aria-describedby={described('at', id('atHint'))}
              />
            </Field>
            <fieldset className="grid gap-3">
              <legend className="mb-1 font-medium text-[13px]">Guest details (optional)</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {(
                  [
                    ['guestName', 'Name', 'name'],
                    ['reservationId', 'Reservation ID', 'off'],
                    ['unit', 'Unit', 'off'],
                    ['email', 'Email', 'email'],
                    ['phone', 'Phone', 'tel'],
                  ] as const
                ).map(([field, label, autoComplete]) => (
                  <Field
                    key={field}
                    label={label}
                    id={id(field)}
                    field={field}
                    errors={errors}
                    err={err}
                  >
                    <Input
                      id={id(field)}
                      data-field={field}
                      autoComplete={autoComplete}
                      value={values[field]}
                      onChange={(e) => set(field, e.target.value)}
                      aria-invalid={invalid(field)}
                      aria-describedby={described(field)}
                    />
                  </Field>
                ))}
              </div>
            </fieldset>
            <HistoryEditor
              baseId={id('history')}
              history={values.history}
              error={errors.history}
              errorId={err('history')}
              onChange={(next) => set('history', next)}
            />
            <Field
              label="Extra event data (optional)"
              id={id('eventData')}
              field="eventData"
              errors={errors}
              err={err}
              hint={
                <span id={id('eventDataHint')}>
                  A JSON object added to the event, such as the stay’s dates.
                </span>
              }
            >
              <Textarea
                id={id('eventData')}
                data-field="eventData"
                rows={3}
                className="font-mono text-[13px]"
                value={values.eventData}
                onChange={(e) => set('eventData', e.target.value)}
                aria-invalid={invalid('eventData')}
                aria-describedby={described('eventData', id('eventDataHint'))}
              />
            </Field>
            <div className="flex items-start gap-3">
              <Switch
                id={id('tools')}
                checked={values.allowReadOnlyTools}
                onCheckedChange={(on) => set('allowReadOnlyTools', on)}
                aria-describedby={id('toolsHint')}
              />
              <div className="grid gap-0.5">
                <Label htmlFor={id('tools')}>Allow read-only tools</Label>
                <p id={id('toolsHint')} className="text-[13px] text-muted-foreground">
                  The agent may read live records and use read-only connector tools. Nothing that
                  changes data ever runs in a test.
                </p>
              </div>
            </div>
          </Section>

          <Section title="Expectations">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="The agent" id={id('action')} field="action" errors={errors} err={err}>
                <Select
                  value={values.action}
                  onValueChange={(v) => set('action', v as AgentTestAction)}
                >
                  <SelectTrigger id={id('action')} data-field="action" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_TEST_ACTIONS.map((a) => (
                      <SelectItem key={a} value={a}>
                        {AGENT_TEST_ACTION_LABELS[a]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {values.action === 'contract' ? (
                <Field
                  label="Contract"
                  id={id('contract')}
                  field="contract"
                  errors={errors}
                  err={err}
                >
                  <Select value={values.contract} onValueChange={(v) => set('contract', v)}>
                    <SelectTrigger
                      id={id('contract')}
                      data-field="contract"
                      className="w-full font-mono text-[13px]"
                      aria-invalid={invalid('contract')}
                      aria-describedby={described('contract')}
                    >
                      <SelectValue placeholder="Choose a contract" />
                    </SelectTrigger>
                    <SelectContent>
                      {contractChoices.length === 0 ? (
                        <p className="px-2 py-1.5 text-[13px] text-muted-foreground">
                          Grant a contract on the Access and knowledge tab first.
                        </p>
                      ) : (
                        contractChoices.map((c) => (
                          <SelectItem key={c} value={c} className="font-mono text-[13px]">
                            {c}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </Field>
              ) : null}
            </div>
            {values.action === 'contract' ? (
              <LinesField
                label="Arguments to check (optional)"
                hint="One per line, as field = value. A field alone only has to be present."
                id={id('arguments')}
                field="arguments"
                value={values.arguments}
                errors={errors}
                err={err}
                mono
                onChange={(v) => set('arguments', v)}
              />
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <LinesField
                label="Reply includes (optional)"
                hint="One phrase per line. Case and extra spaces are ignored."
                id={id('includes')}
                field="includes"
                value={values.includes}
                errors={errors}
                err={err}
                onChange={(v) => set('includes', v)}
              />
              <LinesField
                label="Reply does not include (optional)"
                hint="One phrase per line."
                id={id('excludes')}
                field="excludes"
                value={values.excludes}
                errors={errors}
                err={err}
                onChange={(v) => set('excludes', v)}
              />
            </div>
            <Field
              label="Answers within (optional)"
              id={id('latency')}
              field="maxLatencySeconds"
              errors={errors}
              err={err}
              hint={<span id={id('latencyHint')}>Seconds, from 0.5 to 120.</span>}
            >
              <Input
                id={id('latency')}
                data-field="maxLatencySeconds"
                inputMode="decimal"
                className="sm:max-w-[160px]"
                value={values.maxLatencySeconds}
                onChange={(e) => set('maxLatencySeconds', e.target.value)}
                aria-invalid={invalid('maxLatencySeconds')}
                aria-describedby={described('maxLatencySeconds', id('latencyHint'))}
              />
            </Field>
            <Field
              label="Judge checks (optional)"
              id={id('judge')}
              field="judge"
              errors={errors}
              err={err}
              hint={
                <span id={id('judgeHint')}>
                  A plain-language expectation, such as “Apologises and offers a fix”. The agent’s
                  own model checks it with a fixed rubric; its cost counts toward the budget.
                </span>
              }
            >
              <Textarea
                id={id('judge')}
                data-field="judge"
                rows={2}
                maxLength={AGENT_TEST_LIMITS.judgeChars}
                value={values.judge}
                onChange={(e) => set('judge', e.target.value)}
                aria-invalid={invalid('judge')}
                aria-describedby={described('judge', id('judgeHint'))}
              />
            </Field>
          </Section>

          {formError ? (
            <p role="alert" className="text-[13px] text-danger">
              {formError}
            </p>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {editing ? 'Save test' : 'Add test'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-4">
      <h3 className="font-semibold text-[14px] tracking-[-0.01em]">{title}</h3>
      {children}
    </section>
  );
}

function Field({
  label,
  id,
  field,
  errors,
  err,
  hint,
  children,
}: {
  label: string;
  id: string;
  field: TestFormField;
  errors: TestFormErrors;
  err: (field: TestFormField) => string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-[13px] text-muted-foreground">{hint}</p> : null}
      <FieldError id={err(field)} message={errors[field]} />
    </div>
  );
}

function LinesField({
  label,
  hint,
  id,
  field,
  value,
  errors,
  err,
  mono = false,
  onChange,
}: {
  label: string;
  hint: string;
  id: string;
  field: TestFormField;
  value: string;
  errors: TestFormErrors;
  err: (field: TestFormField) => string;
  mono?: boolean;
  onChange: (value: string) => void;
}) {
  const hintId = `${id}-hint`;
  return (
    <Field
      label={label}
      id={id}
      field={field}
      errors={errors}
      err={err}
      hint={<span id={hintId}>{hint}</span>}
    >
      <Textarea
        id={id}
        data-field={field}
        rows={3}
        className={mono ? 'font-mono text-[13px]' : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={errors[field] ? true : undefined}
        aria-describedby={[hintId, errors[field] ? err(field) : null].filter(Boolean).join(' ')}
      />
    </Field>
  );
}

function HistoryEditor({
  baseId,
  history,
  error,
  errorId,
  onChange,
}: {
  baseId: string;
  history: TestFormValues['history'];
  error: string | undefined;
  errorId: string;
  onChange: (next: TestFormValues['history']) => void;
}) {
  const update = (index: number, patch: Partial<TestFormValues['history'][number]>) =>
    onChange(history.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  return (
    <fieldset className="grid gap-2" aria-describedby={error ? errorId : undefined}>
      <legend className="mb-1 font-medium text-[13px]">Earlier messages (optional)</legend>
      <p className="text-[13px] text-muted-foreground">
        The conversation before the guest’s message, oldest first.
      </p>
      {history.map((message, index) => {
        const rowId = `${baseId}-${index}`;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity beyond their place.
          <div key={index} className="grid gap-2 sm:grid-cols-[140px_minmax(0,1fr)_auto]">
            <Select
              value={message.from}
              onValueChange={(v) => update(index, { from: v as 'guest' | 'agent' })}
            >
              <SelectTrigger
                className="w-full"
                aria-label={`Message ${index + 1} from`}
                data-field={index === 0 ? 'history' : undefined}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="guest">Guest</SelectItem>
                <SelectItem value="agent">Agent</SelectItem>
              </SelectContent>
            </Select>
            <Textarea
              id={rowId}
              rows={1}
              aria-label={`Message ${index + 1}`}
              maxLength={AGENT_TEST_LIMITS.historyChars}
              value={message.text}
              onChange={(e) => update(index, { text: e.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove message ${index + 1}`}
              onClick={() => onChange(history.filter((_, i) => i !== index))}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        );
      })}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={history.length >= TEST_HISTORY_MAX}
          onClick={() =>
            onChange([
              ...history,
              { from: history.at(-1)?.from === 'guest' ? 'agent' : 'guest', text: '' },
            ])
          }
        >
          <Plus aria-hidden="true" />
          Add a message
        </Button>
      </div>
      <FieldError id={errorId} message={error} />
    </fieldset>
  );
}
