'use client';

// Approval details and editable fields (D-314): the details text the step rendered for the
// approver, the fields prefilled when the approval was created (editable while pending), the values
// that were approved, and the Overview's "Approve" dialog for an approval with fields. The rules
// are the service's own (lib/approvals/fields.ts), so the approver sees a problem before sending.

import type { ApprovalDetail } from '@weir/core';
import type { ApprovalFormField } from '@weir/schemas';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Skeleton,
  Textarea,
  toast,
} from '@weir/ui';
import { Check, Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { approvalDetailAction, decideApprovalAction } from '../../../../actions/approvals';
import {
  type FieldDraft,
  fieldChanged,
  fieldDraftOf,
  fieldErrors,
  fieldValueText,
} from '../../../../lib/approvals/fields';
import type { TenantParams } from '../../../../server/tenant-context';

/** The step's details for the approver, as written (line breaks kept). */
export function ApprovalDetailsText({ text }: { text: string }) {
  return (
    <section aria-label="Details" className="rounded-lg border bg-muted/40 px-3.5 py-3">
      <h3 className="font-semibold text-[13px] text-muted-foreground">Details</h3>
      <p className="mt-1 whitespace-pre-wrap break-words text-[13.5px]">{text}</p>
    </section>
  );
}

/** The editable fields of a pending approval. `errors` are shown once the approver tried. */
export function ApprovalFieldInputs({
  fields,
  draft,
  onChange,
  errors,
  disabled,
}: {
  fields: readonly ApprovalFormField[];
  draft: FieldDraft;
  onChange: (key: string, value: string) => void;
  errors: Readonly<Record<string, string>>;
  disabled?: boolean;
}) {
  const base = useId();
  return (
    <fieldset className="flex flex-col gap-3" data-approval-fields>
      <legend className="mb-1 font-semibold text-[13.5px]">Check before approving</legend>
      {fields.map((field) => {
        const id = `${base}-${field.key}`;
        const errorId = `${id}-error`;
        const hintId = `${id}-hint`;
        const error = errors[field.key];
        const changed = fieldChanged(field, draft);
        const range =
          field.type === 'number' && (field.min !== undefined || field.max !== undefined)
            ? [
                field.min !== undefined ? `at least ${field.min.toLocaleString('en-GB')}` : null,
                field.max !== undefined ? `at most ${field.max.toLocaleString('en-GB')}` : null,
              ]
                .filter(Boolean)
                .join(', ')
            : null;
        const hint = [range ? `A number, ${range}` : null, changed ? 'Changed by you' : null]
          .filter(Boolean)
          .join(' · ');
        const describedBy = [error ? errorId : null, hint ? hintId : null]
          .filter(Boolean)
          .join(' ');
        const common = {
          id,
          value: draft[field.key] ?? '',
          disabled,
          'aria-invalid': error ? true : undefined,
          'aria-describedby': describedBy || undefined,
          'aria-required': field.required || undefined,
        } as const;
        return (
          <div key={field.key} className="flex flex-col gap-1.5" data-approval-field={field.key}>
            <Label htmlFor={id}>
              {field.label}
              {field.required ? null : (
                <span className="font-normal text-muted-foreground"> (optional)</span>
              )}
            </Label>
            {field.type === 'longtext' ? (
              <Textarea
                {...common}
                rows={10}
                maxLength={10_000}
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            ) : (
              <Input
                {...common}
                inputMode={field.type === 'number' ? 'decimal' : undefined}
                maxLength={field.type === 'number' ? 30 : 500}
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            )}
            {hint ? (
              <p id={hintId} className="text-muted-foreground text-xs">
                {hint}
              </p>
            ) : null}
            {error ? (
              <p id={errorId} className="text-[13px] text-danger">
                {error}
              </p>
            ) : null}
          </div>
        );
      })}
    </fieldset>
  );
}

/** The fields of a decided approval: what was approved, or what was proposed. */
export function ApprovalFieldValues({
  fields,
  values,
}: {
  fields: readonly ApprovalFormField[];
  values: Readonly<Record<string, unknown>> | null;
}) {
  return (
    <section aria-label={values ? 'Approved values' : 'Proposed values'}>
      <h3 className="mb-1.5 font-semibold text-[13.5px]">
        {values ? 'Approved values' : 'Proposed values'}
      </h3>
      <dl className="grid grid-cols-[minmax(110px,max-content)_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13.5px]">
        {fields.map((field) => (
          <div key={field.key} className="contents">
            <dt className="text-muted-foreground">{field.label}</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words">
              {fieldValueText(field, values)}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * The Overview's Approve for an approval with fields: loads the approval, shows its details and
 * fields prefilled, and approves with what the approver leaves in them.
 */
export function ApproveWithFieldsDialog({
  params,
  approvalId,
  onOpenChange,
  onDecided,
}: {
  params: TenantParams;
  /** The approval to approve; null closes the dialog. */
  approvalId: string | null;
  onOpenChange: (open: boolean) => void;
  onDecided: (detail: ApprovalDetail) => void;
}) {
  const [detail, setDetail] = useState<ApprovalDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<FieldDraft>({});
  const [tried, setTried] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // The page's params: read when an approval opens, without refetching when the parent re-renders.
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    if (!approvalId) return;
    let live = true;
    setDetail(null);
    setLoadError(null);
    setTried(false);
    setServerErrors({});
    void approvalDetailAction(paramsRef.current, approvalId).then((result) => {
      if (!live) return;
      if (result.ok) {
        setDetail(result.value);
        setDraft(fieldDraftOf(result.value.fields));
      } else {
        setLoadError(result.error);
      }
    });
    return () => {
      live = false;
    };
  }, [approvalId]);

  const errors = detail && tried ? { ...fieldErrors(detail.fields, draft), ...serverErrors } : {};

  async function approve() {
    if (!detail || busy) return;
    setTried(true);
    if (Object.keys(fieldErrors(detail.fields, draft)).length > 0) return;
    setBusy(true);
    const result = await decideApprovalAction(params, detail.id, {
      decision: 'approved',
      values: draft,
    });
    setBusy(false);
    if (result.ok) {
      onDecided(detail);
      return;
    }
    if (result.code === 'invalid' && result.fields) {
      const byKey: Record<string, string> = {};
      for (const [path, message] of Object.entries(result.fields)) {
        if (path.startsWith('values.')) byKey[path.slice('values.'.length)] = message;
      }
      setServerErrors(byKey);
      if (Object.keys(byKey).length > 0) return;
    }
    toast.error('Could not record the decision', { description: result.error });
    onOpenChange(false);
  }

  return (
    <Dialog open={approvalId !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{detail ? detail.title : 'Approve this request?'}</DialogTitle>
          <DialogDescription>
            {detail
              ? `Check the values below. ${detail.flowName} resumes on its approved path with them, and the ledger records which ones you changed.`
              : 'Loading the approval.'}
          </DialogDescription>
        </DialogHeader>
        {loadError ? (
          <p className="text-[13px] text-danger">{loadError}</p>
        ) : !detail ? (
          <div className="flex flex-col gap-3" aria-busy="true">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void approve();
            }}
          >
            {detail.details ? <ApprovalDetailsText text={detail.details} /> : null}
            <ApprovalFieldInputs
              fields={detail.fields}
              draft={draft}
              errors={errors}
              disabled={busy}
              onChange={(key, value) => {
                setDraft((d) => ({ ...d, [key]: value }));
                if (serverErrors[key]) setServerErrors(({ [key]: _gone, ...rest }) => rest);
              }}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || !detail.canDecide}>
                {busy ? (
                  <Loader2 aria-hidden="true" className="animate-spin" />
                ) : (
                  <Check aria-hidden="true" />
                )}
                Approve
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
