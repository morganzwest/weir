'use client';

// The events a Jev listens to (D-256): a list of event names with an input to add one (Enter or
// the Add button) and a remove button per name. Used by the New Jev dialog and the Subscriptions
// tab; the service checks the names again.

import { agentEventNameSchema } from '@weir/schemas';
import { Badge, Button, Input } from '@weir/ui';
import { Plus, X, Zap } from 'lucide-react';
import { type KeyboardEvent, useState } from 'react';
import { FieldError } from '../../contracts/_components/field-error';

const MAX_EVENTS = 20;

export function JevEventList({
  id,
  value,
  onChange,
  readOnly = false,
  error,
}: {
  id: string;
  value: readonly string[];
  onChange: (next: string[]) => void;
  readOnly?: boolean;
  error?: string | undefined;
}) {
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState<string | undefined>();
  const message = problem ?? error;

  const add = () => {
    const parsed = agentEventNameSchema.safeParse(draft);
    if (!parsed.success) {
      setProblem(parsed.error.issues[0]?.message);
      return;
    }
    if (!value.includes(parsed.data)) onChange([...value, parsed.data]);
    setDraft('');
    setProblem(undefined);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (draft.trim() !== '') add();
    }
  };

  return (
    <div className="grid gap-2">
      {value.length > 0 ? (
        <ul aria-label="Listens to" className="flex flex-wrap gap-1.5">
          {value.map((name) => (
            <li key={name}>
              <Badge variant="outline" className="max-w-[280px] gap-1 font-mono font-normal">
                <Zap aria-hidden="true" />
                <span className="truncate" title={name}>
                  {name}
                </span>
                {readOnly ? null : (
                  <button
                    type="button"
                    aria-label={`Stop listening to ${name}`}
                    onClick={() => onChange(value.filter((n) => n !== name))}
                    className="-mr-1 inline-flex size-4 items-center justify-center rounded-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X aria-hidden="true" className="size-3" />
                  </button>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12.5px] text-muted-foreground">
          Listens to no events yet, so it never acts.
        </p>
      )}
      {readOnly || value.length >= MAX_EVENTS ? null : (
        <div className="flex gap-2">
          <Input
            id={id}
            value={draft}
            placeholder="guest.message.received"
            spellCheck={false}
            className="font-mono text-[12.5px]"
            aria-invalid={message ? true : undefined}
            aria-describedby={message ? `${id}-error` : undefined}
            onChange={(e) => {
              setDraft(e.target.value);
              setProblem(undefined);
            }}
            onKeyDown={onKeyDown}
          />
          <Button type="button" variant="outline" onClick={add} disabled={draft.trim() === ''}>
            <Plus aria-hidden="true" />
            Add
          </Button>
        </div>
      )}
      <FieldError id={`${id}-error`} message={message} />
    </div>
  );
}
