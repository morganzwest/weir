'use client';

// HubSpot form fields shared by the guided set-up and Edit (D-218, D-356): the account line, the
// reply-as select and the inbox picker. "Every inbox" is its own checkbox, confirmed by typing
// ALL_INBOXES_PHRASE; choosing no inbox never means every inbox.

import type { HubspotTokenInspection } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Checkbox,
  cn,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { TriangleAlert } from 'lucide-react';
import { HUBSPOT_SETUP_COPY } from '../../../../../lib/developers/hubspot-setup';
import { INTEGRATIONS_COPY } from '../../../../../lib/developers/integrations';
import { FieldError } from './integration-form';

const COPY = INTEGRATIONS_COPY.hubspot;
const SETUP = HUBSPOT_SETUP_COPY.inboxes;

/** The account a token or connection belongs to, read only. */
export function AccountLine({ portalId, uiDomain }: { portalId: string; uiDomain: string }) {
  return (
    <p className="text-[13px]">
      HubSpot account <span className="font-mono">{portalId}</span>
      <span className="text-muted-foreground"> · {uiDomain}</span>
    </p>
  );
}

/** Reply-as select: the account's users, with their email when HubSpot gives one. */
export function ReplyAsField({
  formId,
  users,
  value,
  onChange,
  error,
  disabled = false,
}: {
  formId: string;
  users: HubspotTokenInspection['users'];
  value: string;
  onChange: (value: string) => void;
  error: string | undefined;
  disabled?: boolean;
}) {
  const id = `${formId}-replyAs`;
  const known = users.some((user) => user.actorId === value);
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Reply as</Label>
      {users.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{COPY.noUsers}</p>
      ) : (
        <Select value={known ? value : ''} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger
            id={id}
            className="w-full"
            aria-invalid={error ? true : undefined}
            aria-describedby={[`${id}-hint`, error ? `${id}-error` : null]
              .filter(Boolean)
              .join(' ')}
          >
            <SelectValue placeholder="Choose a HubSpot user" />
          </SelectTrigger>
          <SelectContent>
            {users.map((user) => (
              <SelectItem key={user.actorId} value={user.actorId}>
                {user.name}
                {user.email ? <span className="text-muted-foreground"> {user.email}</span> : null}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <p id={`${id}-hint`} className="text-[12.5px] text-muted-foreground">
        Replies appear in HubSpot as sent by this user.
      </p>
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}

/**
 * The inboxes Weir reads (D-356): a checkbox per inbox, and "every inbox" as its own checkbox that
 * asks for typed confirmation unless it was already on. Chosen inboxes HubSpot no longer lists
 * stay, so they can be unticked.
 */
export function InboxScopeField({
  formId,
  inboxes,
  value,
  all,
  allConfirm,
  allAlreadyOn,
  onChange,
  onAll,
  onConfirm,
  error,
  disabled = false,
  hideLegend = false,
}: {
  formId: string;
  inboxes: HubspotTokenInspection['inboxes'];
  value: readonly string[];
  all: boolean;
  allConfirm: string;
  /** Every inbox was on before: no confirmation is asked again. */
  allAlreadyOn: boolean;
  onChange: (value: string[]) => void;
  onAll: (all: boolean) => void;
  onConfirm: (typed: string) => void;
  error: string | undefined;
  disabled?: boolean;
  /** The set-up shows its own heading above the field. */
  hideLegend?: boolean;
}) {
  const id = `${formId}-inboxIds`;
  const listed = new Set(inboxes.map((inbox) => inbox.id));
  const options = [
    ...inboxes,
    ...value
      .filter((inboxId) => !listed.has(inboxId))
      .map((inboxId) => ({ id: inboxId, name: `Inbox ${inboxId} (no longer in HubSpot)` })),
  ];
  const describedBy = [`${id}-hint`, error ? `${id}-error` : null].filter(Boolean).join(' ');
  return (
    <fieldset className="grid gap-2" aria-describedby={describedBy}>
      <legend className={cn('mb-1 font-medium text-sm', hideLegend && 'sr-only')}>
        Inboxes Weir reads
      </legend>
      <p
        id={`${id}-hint`}
        className={cn('text-[12.5px] text-muted-foreground', hideLegend ? 'sr-only' : '-mt-1')}
      >
        {COPY.inboxesHint}
      </p>
      {options.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{SETUP.none}</p>
      ) : (
        <ul className="grid gap-2">
          {options.map((inbox) => {
            const checkboxId = `${id}-${inbox.id}`;
            const checked = all || value.includes(inbox.id);
            return (
              <li key={inbox.id}>
                <Label
                  htmlFor={checkboxId}
                  className={cn(
                    'flex min-h-11 cursor-pointer items-center gap-3 rounded-[10px] border px-3 py-2 font-normal',
                    checked && 'border-foreground bg-muted/50',
                    (all || disabled) && 'cursor-not-allowed',
                  )}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={checked}
                    disabled={all || disabled}
                    aria-invalid={error ? true : undefined}
                    onCheckedChange={(next) =>
                      onChange(
                        options
                          .map((option) => option.id)
                          .filter((optionId) =>
                            optionId === inbox.id ? next === true : value.includes(optionId),
                          ),
                      )
                    }
                  />
                  <span className="font-medium">{inbox.name}</span>
                </Label>
              </li>
            );
          })}
        </ul>
      )}
      <div className="mt-2 flex items-center gap-2">
        <Checkbox
          id={`${id}-all`}
          checked={all}
          disabled={disabled}
          onCheckedChange={(next) => onAll(next === true)}
        />
        <Label htmlFor={`${id}-all`} className="font-normal text-muted-foreground">
          {SETUP.allLabel}
        </Label>
      </div>
      {all && !allAlreadyOn ? (
        <Alert variant="danger">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="grid gap-2">
            <span>{SETUP.allWarning}</span>
            <Label htmlFor={`${id}-confirm`} className="text-foreground">
              {SETUP.confirmLabel}
            </Label>
            <Input
              id={`${id}-confirm`}
              value={allConfirm}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              className="max-w-64 bg-background text-foreground"
              aria-invalid={error ? true : undefined}
              onChange={(event) => onConfirm(event.target.value)}
            />
          </AlertDescription>
        </Alert>
      ) : null}
      <FieldError id={`${id}-error`} message={error} />
    </fieldset>
  );
}
