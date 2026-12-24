'use client';

// Tool calls per turn on the Configuration tab (D-267): how many connector tools the agent may
// call in one conversation turn before it must answer (1 to 8, default 3). Saved with the rest of
// the form; its own block so the reply settings stay apart.

import { AGENT_LIMITS } from '@weir/schemas';
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@weir/ui';
import { useId } from 'react';
import { FieldError } from '../../contracts/_components/field-error';

const CHOICES = Array.from(
  { length: AGENT_LIMITS.maxToolCallsMax - AGENT_LIMITS.maxToolCallsMin + 1 },
  (_, i) => String(AGENT_LIMITS.maxToolCallsMin + i),
);

export function ToolCallsField({
  value,
  disabled,
  error,
  errorId,
  onChange,
}: {
  value: string;
  disabled: boolean;
  error: string | undefined;
  errorId: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const hint = useId();
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>Tool calls per turn</Label>
      <Select value={value} disabled={disabled} onValueChange={onChange}>
        <SelectTrigger
          id={id}
          data-field="maxToolCalls"
          className="w-full"
          aria-invalid={error ? true : undefined}
          aria-describedby={[hint, error ? errorId : null].filter(Boolean).join(' ')}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {CHOICES.map((n) => (
            <SelectItem key={n} value={n}>
              {n}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p id={hint} className="text-[12.5px] text-muted-foreground">
        Lookups in connected systems it may make before it answers. Each one is checked by the
        gateway and recorded.
      </p>
      <FieldError id={errorId} message={error} />
    </div>
  );
}
