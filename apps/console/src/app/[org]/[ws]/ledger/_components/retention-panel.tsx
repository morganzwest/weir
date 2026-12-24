'use client';

// Audit ledger, Retention tab (T6.3, FR-96, prototype gov-pages.md §1.6, D-151): how long each kind
// of data is kept and the legal hold switch. Saving writes `retention.updated`; a shorter period or
// lifting the hold asks for a typed confirmation first (CLAUDE.md UI rule, D-156), because the
// next nightly sweep then scrubs data for good. The server refuses such a save without it too.

import type { RetentionSnapshot } from '@weir/core';
import {
  LEDGER_RETENTION_YEARS,
  POLICY_LIMITS,
  RETENTION_CONFIRM_WORD,
  RETENTION_COPY,
  type RetentionSettings,
  retentionRedactsSooner,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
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
  toast,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { saveRetentionAction } from '../../../../../actions/retention';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

export interface RetentionPanelProps {
  orgSlug: string;
  workspaceId: string;
  initial: RetentionSnapshot;
}

interface FormValues {
  ledgerYears: string;
  payloadDays: string;
  transcriptDays: string;
  legalHold: boolean;
}

const formOf = (s: RetentionSettings): FormValues => ({
  ledgerYears: String(s.retention.ledgerYears),
  payloadDays: String(s.retention.payloadDays),
  transcriptDays: String(s.retention.transcriptDays),
  legalHold: s.legalHold,
});

const whole = (value: string, min: number, max: number): number | null => {
  if (!/^\d+$/.test(value.trim())) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
};

/**
 * The typed confirmation for a save that redacts sooner: states the consequence and needs
 * RETENTION_CONFIRM_WORD typed exactly before "Save retention" goes through.
 */
function TypedRetentionConfirm({
  open,
  onOpenChange,
  busy,
  description,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  description: string;
  onConfirm: (typed: string) => void;
}) {
  const restoreFocus = useReturnFocus(open);
  const inputId = useId();
  const errorId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!open) {
      setTyped('');
      setError(undefined);
    }
  }, [open]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (typed !== RETENTION_CONFIRM_WORD) {
      setError(RETENTION_COPY.confirmNeeded);
      inputRef.current?.focus();
      return;
    }
    onConfirm(typed);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Redact data sooner?</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={inputId}>
              Type <span className="font-mono">{RETENTION_CONFIRM_WORD}</span> to confirm
            </Label>
            <Input
              ref={inputRef}
              id={inputId}
              autoComplete="off"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : hintId}
            />
            <span id={hintId} className="sr-only">
              This cannot be undone.
            </span>
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {RETENTION_COPY.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RetentionPanel({ orgSlug, workspaceId, initial }: RetentionPanelProps) {
  const params = { org: orgSlug, ws: workspaceId };
  const base = useId();
  const id = (key: string) => `${base}-${key}`;
  const [snapshot, setSnapshot] = useState(initial);
  const [values, setValues] = useState<FormValues>(() => formOf(initial));
  const [errors, setErrors] = useState<Partial<Record<keyof FormValues, string>>>({});
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState<{ next: RetentionSettings; lose: string[] } | null>(
    null,
  );

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  function parse(): RetentionSettings | null {
    const { payloadDays: p, transcriptDays: t } = POLICY_LIMITS;
    const payloadDays = whole(values.payloadDays, p.min, p.max);
    const transcriptDays = whole(values.transcriptDays, t.min, t.max);
    const next: typeof errors = {};
    if (payloadDays === null) next.payloadDays = `Enter ${p.min} to ${p.max} days`;
    if (transcriptDays === null) next.transcriptDays = `Enter ${t.min} to ${t.max} days`;
    setErrors(next);
    if (payloadDays === null || transcriptDays === null) {
      toast.error(RETENTION_COPY.invalid, { description: RETENTION_COPY.invalidDetail });
      return null;
    }
    return {
      retention: { ledgerYears: Number(values.ledgerYears), payloadDays, transcriptDays },
      legalHold: values.legalHold,
    };
  }

  async function save(next: RetentionSettings, confirm?: string) {
    setSaving(true);
    const result = await saveRetentionAction(params, {
      expectedUpdatedAt: snapshot.updatedAt,
      ...next,
      ...(confirm ? { confirm } : {}),
    });
    setSaving(false);
    setConfirming(null);
    if (!result.ok) {
      if (result.code === 'invalid') {
        toast.error(RETENTION_COPY.invalid, { description: RETENTION_COPY.invalidDetail });
      } else {
        toast.error(result.code === 'conflict' ? RETENTION_COPY.changed : result.error);
      }
      return;
    }
    setSnapshot(result.value.settings);
    setValues(formOf(result.value.settings));
    if (result.value.changed) {
      toast.success(RETENTION_COPY.saved, { description: RETENTION_COPY.savedDetail });
    } else {
      toast(RETENTION_COPY.noChanges);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const next = parse();
    if (!next) return;
    const lose = retentionRedactsSooner(snapshot, next);
    if (lose.length > 0) {
      setConfirming({ next, lose });
      return;
    }
    void save(next);
  }

  const described = (key: string, hint: boolean) =>
    [hint ? `${id(key)}-hint` : null, errors[key as keyof FormValues] ? `${id(key)}-error` : null]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <Card className="max-w-[720px]">
      <CardHeader>
        <CardTitle>
          <h2>{RETENTION_COPY.title}</h2>
        </CardTitle>
        <CardDescription>{RETENTION_COPY.description}</CardDescription>
      </CardHeader>
      <form onSubmit={onSubmit} noValidate aria-label={RETENTION_COPY.title}>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('ledgerYears')}>{RETENTION_COPY.ledgerLabel}</Label>
            <Select
              value={values.ledgerYears}
              disabled={saving}
              onValueChange={(value) => set('ledgerYears', value)}
            >
              <SelectTrigger
                id={id('ledgerYears')}
                className="w-full"
                aria-describedby={`${id('ledgerYears')}-hint`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LEDGER_RETENTION_YEARS.map((years) => (
                  <SelectItem key={years} value={String(years)}>
                    {years} {years === 1 ? 'year' : 'years'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={`${id('ledgerYears')}-hint`} className="text-muted-foreground text-xs">
              {RETENTION_COPY.ledgerHint}
            </p>
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('payloadDays')}>{RETENTION_COPY.payloadsLabel}</Label>
            <Input
              id={id('payloadDays')}
              type="number"
              inputMode="numeric"
              min={POLICY_LIMITS.payloadDays.min}
              max={POLICY_LIMITS.payloadDays.max}
              value={values.payloadDays}
              disabled={saving}
              onChange={(e) => set('payloadDays', e.target.value)}
              aria-invalid={errors.payloadDays ? true : undefined}
              aria-describedby={described('payloadDays', false)}
            />
            <FieldError id={`${id('payloadDays')}-error`} message={errors.payloadDays} />
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('transcriptDays')}>{RETENTION_COPY.transcriptsLabel}</Label>
            <Input
              id={id('transcriptDays')}
              type="number"
              inputMode="numeric"
              min={POLICY_LIMITS.transcriptDays.min}
              max={POLICY_LIMITS.transcriptDays.max}
              value={values.transcriptDays}
              disabled={saving}
              onChange={(e) => set('transcriptDays', e.target.value)}
              aria-invalid={errors.transcriptDays ? true : undefined}
              aria-describedby={described('transcriptDays', false)}
            />
            <FieldError id={`${id('transcriptDays')}-error`} message={errors.transcriptDays} />
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('legalHold')}>{RETENTION_COPY.holdLabel}</Label>
            <div className="flex min-h-9 items-center gap-2.5">
              <Switch
                id={id('legalHold')}
                checked={values.legalHold}
                disabled={saving}
                onCheckedChange={(checked) => set('legalHold', checked)}
                aria-describedby={`${id('legalHold')}-hint`}
              />
              <span id={`${id('legalHold')}-hint`} className="text-sm">
                {RETENTION_COPY.holdSwitch}
              </span>
            </div>
          </div>
        </CardContent>
        <CardFooter className="mt-5 justify-end border-t pt-4">
          <Button type="submit" disabled={saving}>
            {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {RETENTION_COPY.save}
          </Button>
        </CardFooter>
      </form>
      <TypedRetentionConfirm
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        busy={saving}
        description={
          confirming
            ? `The next nightly sweep redacts ${confirming.lose.join(', ')}. Redacted data cannot be recovered.`
            : ''
        }
        onConfirm={(typed) => {
          if (confirming) void save(confirming.next, typed);
        }}
      />
    </Card>
  );
}
