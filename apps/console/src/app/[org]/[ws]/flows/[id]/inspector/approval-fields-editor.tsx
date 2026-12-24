'use client';

// The editable fields of a Human approval step (D-314): per field its label, name (how later steps
// read it, `values.<name>`), type, prefilled value (a template with the value picker), whether it
// is required and, for numbers, the smallest and largest value. Edited whole as one list.

import { APPROVAL_FIELD_LIMITS, type ApprovalFieldType } from '@weir/schemas';
import {
  Button,
  Checkbox,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useId } from 'react';
import {
  approvalFieldKeyOf,
  type DraftApprovalField,
  newApprovalField,
} from '../../../../../../lib/flow-builder/inspector-forms';
import { FieldError } from '../../../contracts/_components/field-error';
import { TemplateInput } from './template-field';

const TYPE_LABELS: Readonly<Record<ApprovalFieldType, string>> = {
  text: 'Short text',
  longtext: 'Long text',
  number: 'Number',
};

export function ApprovalFieldsEditor({
  fields,
  errors,
  readOnly,
  onChange,
}: {
  fields: DraftApprovalField[];
  /** Problems by `<index>.<part>` (`0.key`), and `list` for the list itself. */
  errors: Readonly<Record<string, string>>;
  readOnly?: boolean;
  onChange: (next: DraftApprovalField[]) => void;
}) {
  const base = useId();
  const patch = (i: number, next: Partial<DraftApprovalField>) =>
    onChange(fields.map((f, j) => (j === i ? { ...f, ...next } : f)));

  return (
    <div className="grid gap-3">
      {fields.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          No fields. Add one to let the approver check or change a value, such as an amount or an
          email, before approving.
        </p>
      ) : (
        <ol className="grid gap-3">
          {fields.map((field, i) => {
            const id = `${base}-${field.uid}`;
            const label = `Field ${i + 1}`;
            const err = (part: string) => errors[`${i}.${part}`];
            return (
              <li
                key={field.uid}
                className="grid gap-2.5 rounded-[10px] border p-3"
                data-approval-field-row
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11.5px] text-muted-foreground">{label}</span>
                  {readOnly ? null : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${label.toLowerCase()}`}
                      onClick={() => onChange(fields.filter((_, j) => j !== i))}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  )}
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`${id}-label`} className="text-[13px]">
                    Label
                  </Label>
                  <Input
                    id={`${id}-label`}
                    value={field.label}
                    readOnly={readOnly}
                    maxLength={APPROVAL_FIELD_LIMITS.labelMax}
                    placeholder="Amount to refund"
                    aria-invalid={err('label') ? true : undefined}
                    aria-describedby={err('label') ? `${id}-label-error` : undefined}
                    onChange={(e) => {
                      const nextLabel = e.target.value;
                      // The name follows the label until someone changes the name themselves.
                      const follows =
                        field.key === approvalFieldKeyOf(field.label) ||
                        /^field\d+$/.test(field.key);
                      const nextKey = approvalFieldKeyOf(nextLabel);
                      patch(i, {
                        label: nextLabel,
                        ...(follows && nextKey !== '' ? { key: nextKey } : {}),
                      });
                    }}
                  />
                  <FieldError id={`${id}-label-error`} message={err('label')} />
                </div>
                <div className="grid gap-3 @[440px]:grid-cols-2">
                  <div className="grid content-start gap-1">
                    <Label htmlFor={`${id}-key`} className="text-[13px]">
                      Name
                    </Label>
                    <Input
                      id={`${id}-key`}
                      value={field.key}
                      readOnly={readOnly}
                      maxLength={APPROVAL_FIELD_LIMITS.keyMax}
                      spellCheck={false}
                      className="font-mono text-[12.5px]"
                      aria-invalid={err('key') ? true : undefined}
                      aria-describedby={err('key') ? `${id}-key-error` : `${id}-key-hint`}
                      onChange={(e) => patch(i, { key: e.target.value.replace(/\s+/g, '') })}
                    />
                    {err('key') ? (
                      <FieldError id={`${id}-key-error`} message={err('key')} />
                    ) : (
                      <p id={`${id}-key-hint`} className="text-[12px] text-muted-foreground">
                        Later steps read it as <code className="font-mono">values.{field.key}</code>
                      </p>
                    )}
                  </div>
                  <div className="grid content-start gap-1">
                    <Label htmlFor={`${id}-type`} className="text-[13px]">
                      Type
                    </Label>
                    <Select
                      value={field.type}
                      disabled={readOnly}
                      onValueChange={(v) =>
                        patch(i, {
                          type: v as ApprovalFieldType,
                          ...(v === 'number' ? {} : { min: '', max: '' }),
                        })
                      }
                    >
                      <SelectTrigger
                        id={`${id}-type`}
                        aria-label={`${label}: type`}
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(TYPE_LABELS) as ApprovalFieldType[]).map((type) => (
                          <SelectItem key={type} value={type}>
                            {TYPE_LABELS[type]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="grid gap-1">
                  <span id={`${id}-value-label`} className="font-medium text-[13px]">
                    Prefilled value
                  </span>
                  <TemplateInput
                    id={`${id}-value`}
                    labelId={`${id}-value-label`}
                    label={`${field.label || label}: prefilled value`}
                    setting={`fields.${i}.value`}
                    value={field.value}
                    rows={field.type === 'longtext' ? 3 : undefined}
                    readOnly={readOnly}
                    invalid={Boolean(err('value'))}
                    describedBy={err('value') ? `${id}-value-error` : undefined}
                    onChange={(value) => patch(i, { value })}
                  />
                  <FieldError id={`${id}-value-error`} message={err('value')} />
                </div>
                {field.type === 'number' ? (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="grid content-start gap-1">
                      <Label htmlFor={`${id}-min`} className="text-[13px]">
                        Smallest (optional)
                      </Label>
                      <Input
                        id={`${id}-min`}
                        value={field.min}
                        readOnly={readOnly}
                        inputMode="decimal"
                        aria-invalid={err('min') ? true : undefined}
                        aria-describedby={err('min') ? `${id}-min-error` : undefined}
                        onChange={(e) => patch(i, { min: e.target.value })}
                      />
                      <FieldError id={`${id}-min-error`} message={err('min')} />
                    </div>
                    <div className="grid content-start gap-1">
                      <Label htmlFor={`${id}-max`} className="text-[13px]">
                        Largest (optional)
                      </Label>
                      <Input
                        id={`${id}-max`}
                        value={field.max}
                        readOnly={readOnly}
                        inputMode="decimal"
                        aria-invalid={err('max') ? true : undefined}
                        aria-describedby={err('max') ? `${id}-max-error` : undefined}
                        onChange={(e) => patch(i, { max: e.target.value })}
                      />
                      <FieldError id={`${id}-max-error`} message={err('max')} />
                    </div>
                  </div>
                ) : null}
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={`${id}-required`}
                    checked={field.required}
                    disabled={readOnly}
                    onCheckedChange={(checked) => patch(i, { required: checked === true })}
                  />
                  <Label htmlFor={`${id}-required`} className="font-normal text-[13px]">
                    The approver must fill it in
                  </Label>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <FieldError id={`${base}-list-error`} message={errors.list} />
      {readOnly ? null : (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={fields.length >= APPROVAL_FIELD_LIMITS.maxFields}
            onClick={() => onChange([...fields, newApprovalField(fields)])}
          >
            <Plus aria-hidden="true" />
            Add field
          </Button>
        </div>
      )}
    </div>
  );
}
