'use client';

// The builder's dialogs (T5.5, prototype build-pages §3.6, §3.8 to §3.11,
// §3.13; SPEC FR-63, FR-64, FR-66, FR-67, FR-68; D-32, D-152). Presentational: the builder owns
// the state and calls the server actions; these render the copy and collect input.

import type { FlowVersionRow } from '@weir/core';
import {
  type EventCheck,
  type FlowDraft,
  type FlowIssue,
  TEST_EFFECTS,
  TEST_RUN_COPY,
  type TestEffects,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Switch,
  Textarea,
  toast,
} from '@weir/ui';
import {
  CircleAlert,
  CircleCheck,
  CircleMinus,
  CircleX,
  History,
  Loader2,
  Play,
  TriangleAlert,
} from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { formatDateTime } from '../../../../../lib/events/format';
import {
  type FlowDiff,
  hasStepChanges,
  PUBLISH_COPY,
  parsePayload,
  parseSettingsForm,
  type SettingsErrors,
  type SettingsForm,
  settingsFormErrors,
} from '../../../../../lib/flow-builder/publish';
import { FieldError } from '../../contracts/_components/field-error';

function IssueList({
  issues,
  nameOf,
  onGoTo,
}: {
  issues: readonly FlowIssue[];
  nameOf: (nodeId: string) => string | undefined;
  onGoTo: (nodeId: string) => void;
}) {
  return (
    <ul className="grid max-h-[50vh] gap-2 overflow-y-auto">
      {issues.map((issue, i) => {
        const error = issue.severity === 'error';
        const Icon = error ? CircleX : TriangleAlert;
        const name = issue.nodeId ? nameOf(issue.nodeId) : undefined;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: issues are positional and recomputed together.
          <li key={i}>
            <Alert variant={error ? 'danger' : 'warning'}>
              <Icon aria-hidden="true" />
              <AlertTitle className="sr-only">{error ? 'Error' : 'Warning'}</AlertTitle>
              <AlertDescription className="text-foreground">
                <p>{issue.message}</p>
                {issue.nodeId && name !== undefined ? (
                  <button
                    type="button"
                    className="mt-1 rounded-sm text-left font-medium underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => issue.nodeId && onGoTo(issue.nodeId)}
                  >
                    {PUBLISH_COPY.goTo(name)}
                  </button>
                ) : null}
              </AlertDescription>
            </Alert>
          </li>
        );
      })}
    </ul>
  );
}

/** Validate result, or "Fix errors before publishing" (build-pages §3.6, §3.9). */
export function IssuesDialog({
  open,
  onOpenChange,
  issues,
  publishing,
  nameOf,
  onGoTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issues: readonly FlowIssue[];
  publishing: boolean;
  nameOf: (nodeId: string) => string | undefined;
  onGoTo: (nodeId: string) => void;
}) {
  const errors = issues.filter((i) => i.severity === 'error').length;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>
            {publishing ? PUBLISH_COPY.fixTitle : PUBLISH_COPY.validateTitle(errors)}
          </DialogTitle>
          <DialogDescription>
            {publishing ? PUBLISH_COPY.fixBody : PUBLISH_COPY.validateBody(errors)}
          </DialogDescription>
        </DialogHeader>
        <IssueList
          issues={publishing ? issues.filter((i) => i.severity === 'error') : issues}
          nameOf={nameOf}
          onGoTo={(id) => {
            onOpenChange(false);
            onGoTo(id);
          }}
        />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Publish v{n+1} with the diff and an optional change note (build-pages §3.9, FR-66, D-352). */
export function PublishDialog({
  open,
  onOpenChange,
  next,
  description,
  diff,
  warnings,
  onPublish,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  next: number;
  description: string;
  diff: FlowDiff | null;
  warnings: readonly string[];
  onPublish: (note: string) => Promise<string | null>;
}) {
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const noteId = useId();
  const errorId = useId();
  useEffect(() => {
    if (open) {
      setNote('');
      setError(undefined);
    }
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const failure = await onPublish(note.trim());
    setBusy(false);
    if (failure) setError(failure);
  };

  const items: { text: string; tone: string }[] = diff
    ? [
        ...diff.added.map((n) => ({ text: PUBLISH_COPY.added(n), tone: 'text-success' })),
        ...diff.removed.map((n) => ({ text: PUBLISH_COPY.removed(n), tone: 'text-danger' })),
        ...diff.changed.map((n) => ({ text: PUBLISH_COPY.changed(n), tone: '' })),
        ...(diff.connectionsChanged ? [{ text: PUBLISH_COPY.connections, tone: '' }] : []),
        ...(diff.moved > 0
          ? [{ text: PUBLISH_COPY.moved(diff.moved), tone: 'text-muted-foreground' }]
          : []),
        ...(diff.metadataChanged ? [{ text: PUBLISH_COPY.metadata, tone: '' }] : []),
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-[560px]">
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{PUBLISH_COPY.publishTitle(next)}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <section aria-labelledby={`${noteId}-changes`} className="grid gap-1.5">
            <h3 id={`${noteId}-changes`} className="font-medium text-sm">
              {PUBLISH_COPY.changes}
            </h3>
            {diff === null ? (
              <p className="flex items-center gap-2 text-muted-foreground text-sm">
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                Comparing with the live version…
              </p>
            ) : hasStepChanges(diff) ? (
              <ul
                className="grid max-h-[200px] gap-1 overflow-y-auto text-sm"
                data-testid="publish-changes"
              >
                {items.map((item, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the list is rebuilt as a whole.
                  <li key={i} className={item.tone}>
                    {item.text}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-sm">{PUBLISH_COPY.noChanges}</p>
            )}
          </section>
          {warnings.length > 0 ? (
            <Alert variant="warning">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription className="text-foreground">
                {PUBLISH_COPY.warnings(warnings)}
              </AlertDescription>
            </Alert>
          ) : null}
          <div className="grid gap-1.5">
            <Label htmlFor={noteId}>{PUBLISH_COPY.noteLabel}</Label>
            <Textarea
              id={noteId}
              rows={2}
              maxLength={500}
              placeholder={PUBLISH_COPY.notePlaceholder}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {PUBLISH_COPY.publishTitle(next)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Test run (build-pages §3.8, FR-67, D-32). Simulates changes unless told otherwise (ADR 0009). */
export function TestRunDialog({
  open,
  onOpenChange,
  what,
  errorCount,
  initialPayload,
  onStart,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  what: string;
  errorCount: number;
  initialPayload: string;
  /** Returns an error to show, the blocked checks, or null once started. */
  onStart: (
    data: Record<string, unknown>,
    effects: TestEffects,
  ) => Promise<{ error: string } | { blocked: EventCheck[] } | null>;
}) {
  const [text, setText] = useState(initialPayload);
  const [effects, setEffects] = useState<TestEffects>('simulate');
  const [error, setError] = useState<string>();
  const [blocked, setBlocked] = useState<EventCheck[] | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const effectsId = useId();
  const errorId = useId();
  // biome-ignore lint/correctness/useExhaustiveDependencies: refill only when the dialog opens.
  useEffect(() => {
    if (open) {
      setText(initialPayload);
      setEffects('simulate');
      setError(undefined);
      setBlocked(null);
    }
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parsePayload(text);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    const outcome = await onStart(parsed.data, effects);
    setBusy(false);
    if (!outcome) return;
    if ('error' in outcome) setError(outcome.error);
    else setBlocked(outcome.blocked);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-[640px]">
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{PUBLISH_COPY.testTitle}</DialogTitle>
            <DialogDescription>{PUBLISH_COPY.testBody(what)}</DialogDescription>
          </DialogHeader>
          {errorCount > 0 ? (
            <Alert variant="warning">
              <TriangleAlert aria-hidden="true" />
              <AlertTitle className="text-foreground">
                {PUBLISH_COPY.testErrors(errorCount)}
              </AlertTitle>
              <AlertDescription className="text-foreground">
                {PUBLISH_COPY.testErrorsBody}
              </AlertDescription>
            </Alert>
          ) : null}
          <Alert variant="info">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="text-foreground">
              {TEST_RUN_COPY.neverSent}
            </AlertDescription>
          </Alert>
          <div className="grid gap-2">
            <p id={effectsId} className="font-medium text-sm">
              {TEST_RUN_COPY.legend}
            </p>
            <RadioGroup
              value={effects}
              onValueChange={(value) => setEffects(value === 'real' ? 'real' : 'simulate')}
              aria-labelledby={effectsId}
            >
              {TEST_EFFECTS.map((value) => (
                <div key={value} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
                  <RadioGroupItem
                    value={value}
                    id={`${effectsId}-${value}`}
                    aria-describedby={`${effectsId}-${value}-hint`}
                  />
                  <Label htmlFor={`${effectsId}-${value}`} className="font-normal">
                    {TEST_RUN_COPY[value]}
                  </Label>
                  <p
                    id={`${effectsId}-${value}-hint`}
                    className="col-start-2 text-[13px] text-muted-foreground"
                  >
                    {value === 'real' ? TEST_RUN_COPY.realBody : TEST_RUN_COPY.simulateBody}
                  </p>
                </div>
              ))}
            </RadioGroup>
          </div>
          {blocked ? (
            <Alert variant="danger">
              <CircleX aria-hidden="true" />
              <AlertTitle className="text-foreground">{PUBLISH_COPY.testBlocked}</AlertTitle>
              <AlertDescription className="text-foreground">
                <p>{PUBLISH_COPY.testBlockedBody}</p>
                <ul className="mt-1 grid gap-0.5">
                  {blocked.map((check) => (
                    <li key={check.k} className="flex items-center gap-1.5">
                      {check.ok === false ? (
                        <CircleX aria-hidden="true" className="size-3.5 flex-none text-danger" />
                      ) : check.ok ? (
                        <CircleCheck
                          aria-hidden="true"
                          className="size-3.5 flex-none text-success"
                        />
                      ) : (
                        <CircleMinus
                          aria-hidden="true"
                          className="size-3.5 flex-none text-muted-foreground"
                        />
                      )}
                      <span>
                        {check.k}: {check.ok === false ? 'failed' : check.ok ? 'passed' : 'skipped'}
                        {check.d ? ` · ${check.d}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
          <div className="grid gap-1.5">
            <Label htmlFor={id}>{PUBLISH_COPY.payloadLabel}</Label>
            <Textarea
              id={id}
              rows={12}
              spellCheck={false}
              className="font-mono text-[12.5px]"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Play aria-hidden="true" />
              )}
              Start test run
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Version history with restore-to-draft (build-pages §3.10, FR-68). */
export function VersionsSheet({
  open,
  onOpenChange,
  flowName,
  versions,
  timeZone,
  canRestore,
  onRestore,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  flowName: string;
  versions: FlowVersionRow[] | null;
  timeZone: string;
  canRestore: boolean;
  onRestore: (version: number) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="sm:max-w-[480px]">
        <SheetHeader>
          <SheetTitle>{PUBLISH_COPY.versionsTitle}</SheetTitle>
          <SheetDescription>{PUBLISH_COPY.versionsSubtitle(flowName)}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          {versions === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Loading versions…
            </p>
          ) : versions.length === 0 ? (
            <EmptyState
              icon={History}
              headingLevel={3}
              title={PUBLISH_COPY.versionsEmpty}
              description={PUBLISH_COPY.versionsEmptyBody}
            />
          ) : (
            <ul className="grid gap-2" aria-label="Versions">
              {versions.map((v) => (
                <li key={v.version} className="flex items-start gap-3 rounded-lg border p-3">
                  <Badge variant={v.live ? 'success' : 'outline'}>v{v.version}</Badge>
                  <div className="min-w-0 flex-1">
                    {v.note ? (
                      <p className="break-words font-medium text-sm">{v.note}</p>
                    ) : (
                      <p className="text-muted-foreground text-sm italic">{PUBLISH_COPY.noNote}</p>
                    )}
                    <p className="text-muted-foreground text-xs">
                      {v.publishedByName ?? 'Former member'} ·{' '}
                      <time
                        dateTime={v.publishedAt}
                        title={formatDateTime(v.publishedAt, timeZone)}
                      >
                        {formatDateTime(v.publishedAt, timeZone).replace(/:\d{2}$/, '')}
                      </time>{' '}
                      · {PUBLISH_COPY.runsOf(v.runs)}
                    </p>
                  </div>
                  {v.live ? (
                    <Badge variant="success">Live</Badge>
                  ) : canRestore ? (
                    <Button size="sm" variant="outline" onClick={() => onRestore(v.version)}>
                      {PUBLISH_COPY.restore}
                      <span className="sr-only"> v{v.version}</span>
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** Flow settings (build-pages §3.11); saved into the draft. */
export function SettingsDialog({
  open,
  onOpenChange,
  settings,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settings: FlowDraft['settings'];
  onSave: (settings: FlowDraft['settings']) => void;
}) {
  const toForm = (s: FlowDraft['settings']): SettingsForm => ({
    retries: String(s.retries),
    timeoutMinutes: String(s.timeoutMinutes),
    concurrency: String(s.concurrency),
    idempotency: s.idempotency,
  });
  const [form, setForm] = useState<SettingsForm>(() => toForm(settings));
  // D-278: off when the flow never set it.
  const [handoff, setHandoff] = useState(settings.handoffOnFailure === true);
  const [errors, setErrors] = useState<SettingsErrors>({});
  const baseId = useId();
  const ids = {
    retries: `${baseId}-retries`,
    timeoutMinutes: `${baseId}-timeout`,
    concurrency: `${baseId}-concurrency`,
    idempotency: `${baseId}-idem`,
  };
  const handoffId = `${baseId}-handoff`;
  const hintId = (key: keyof SettingsForm) => `${ids[key]}-hint`;
  const errorId = (key: keyof SettingsForm) => `${ids[key]}-error`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refill only when the dialog opens.
  useEffect(() => {
    if (open) {
      setForm(toForm(settings));
      setHandoff(settings.handoffOnFailure === true);
      setErrors({});
    }
  }, [open]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = settingsFormErrors(form);
    const parsed = parseSettingsForm(form);
    if (!parsed) {
      setErrors(found);
      toast.error(PUBLISH_COPY.settingsInvalid, { description: PUBLISH_COPY.settingsInvalidBody });
      const first = (Object.keys(found) as (keyof SettingsForm)[])[0];
      if (first) document.getElementById(ids[first])?.focus();
      return;
    }
    onSave(handoff ? { ...parsed, handoffOnFailure: true } : parsed);
    onOpenChange(false);
    toast.success(PUBLISH_COPY.settingsSaved);
  };
  const field = (key: keyof SettingsForm) => ({
    id: ids[key],
    value: form[key],
    'aria-invalid': errors[key] ? true : undefined,
    'aria-describedby': errors[key] ? `${hintId(key)} ${errorId(key)}` : hintId(key),
    onChange: (e: { target: { value: string } }) => {
      setForm((f) => ({ ...f, [key]: e.target.value }));
      setErrors(({ [key]: _cleared, ...rest }) => rest);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[620px]">
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{PUBLISH_COPY.settingsTitle}</DialogTitle>
            <DialogDescription>{PUBLISH_COPY.settingsBody}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="grid content-start gap-1.5">
              <Label htmlFor={ids.retries}>Retries per step</Label>
              <Input type="number" min={0} max={10} inputMode="numeric" {...field('retries')} />
              <p id={hintId('retries')} className="text-[12.5px] text-muted-foreground">
                Exponential backoff from 1 s
              </p>
              <FieldError id={errorId('retries')} message={errors.retries} />
            </div>
            <div className="grid content-start gap-1.5">
              <Label htmlFor={ids.timeoutMinutes}>Run timeout (minutes)</Label>
              <Input
                type="number"
                min={1}
                max={527_040}
                inputMode="numeric"
                {...field('timeoutMinutes')}
              />
              <p id={hintId('timeoutMinutes')} className="text-[12.5px] text-muted-foreground">
                {PUBLISH_COPY.settingsTimeoutHint}
              </p>
              <FieldError id={errorId('timeoutMinutes')} message={errors.timeoutMinutes} />
            </div>
            <div className="grid content-start gap-1.5">
              <Label htmlFor={ids.concurrency}>Concurrency limit</Label>
              <Input
                type="number"
                min={1}
                max={1000}
                inputMode="numeric"
                {...field('concurrency')}
              />
              <p id={hintId('concurrency')} className="text-[12.5px] text-muted-foreground">
                Extra runs queue
              </p>
              <FieldError id={errorId('concurrency')} message={errors.concurrency} />
            </div>
            <div className="grid content-start gap-1.5 sm:col-span-3">
              <Label htmlFor={ids.idempotency}>Idempotency key</Label>
              <Input
                className="font-mono"
                autoComplete="off"
                maxLength={500}
                {...field('idempotency')}
              />
              <p id={hintId('idempotency')} className="text-[12.5px] text-muted-foreground">
                Expression evaluated on the trigger event. Duplicate keys within the policy window
                are dropped. Leave empty for no check.
              </p>
              <FieldError id={errorId('idempotency')} message={errors.idempotency} />
            </div>
            <div className="flex items-start gap-3 sm:col-span-3">
              <Switch
                id={handoffId}
                checked={handoff}
                aria-describedby={`${handoffId}-hint`}
                onCheckedChange={setHandoff}
                className="mt-0.5"
              />
              <div className="grid gap-0.5">
                <Label htmlFor={handoffId}>Hand off when a run fails</Label>
                <p id={`${handoffId}-hint`} className="text-[12.5px] text-muted-foreground">
                  A failed run hands its conversation to your team through the hand-off rules in
                  Settings, and agents stop replying to it.
                </p>
              </div>
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit">Save to draft</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
