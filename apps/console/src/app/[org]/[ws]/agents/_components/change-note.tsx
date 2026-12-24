'use client';

// The optional change note of a save (D-261): kept with the version the save creates and shown on
// the History tab. Never written to the ledger (it may name people, D-95).

import { AGENT_LIMITS } from '@weir/schemas';
import { Input, Label } from '@weir/ui';
import { useId } from 'react';

export function ChangeNote({
  value,
  onChange,
  disabled,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div className={`grid min-w-0 gap-1 ${className ?? ''}`}>
      <Label htmlFor={id} className="font-normal text-[13px] text-muted-foreground">
        Change note (optional)
      </Label>
      <Input
        id={id}
        value={value}
        maxLength={AGENT_LIMITS.noteMax}
        placeholder="What changed and why"
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={hintId}
      />
      <span id={hintId} className="sr-only">
        Shown with this version on the History tab.
      </span>
    </div>
  );
}

/** The note to send: trimmed, nothing when empty. */
export const noteOf = (value: string) => (value.trim() ? { note: value.trim() } : {});
