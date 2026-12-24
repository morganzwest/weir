'use client';

// Settings > Hand-off rules (D-338), "Hand-off to a person" card (D-275): where Weir tells the team when an
// agent or flow hands a conversation to a person. The bell always rings for the chosen role; the
// Teams point posts to channels that hear `handoff_requested`; the HubSpot point assigns the thread
// to a chosen user per account and adds an internal comment. Also adds the `conversation.handoff`
// contract that agents are granted on their Access tab. Owner and Admin only (the page checks,
// the service authorises).

import { HANDOFF_COPY, type HandoffSettingsView, type HubspotUserOption } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  toast,
} from '@weir/ui';
import { Info, Loader2, Plus } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import {
  addHandoffContractAction,
  handoffAssigneeOptionsAction,
  saveHandoffSettingsAction,
} from '../../../../../actions/handoffs';
import {
  bellRoleOptions,
  HANDOFFS_COPY,
  type HandoffSettingsForm,
  handoffSettingsForm,
  handoffSettingsInput,
} from '../../../../../lib/handoffs';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FormAlert, SwitchField } from './integration-form';

const COPY = HANDOFFS_COPY.card;
const NOBODY = 'none';

type Users =
  | { state: 'loading' }
  | { state: 'ready'; users: HubspotUserOption[] }
  | { state: 'failed' };

export function HandoffCard({
  params,
  initial,
}: {
  params: TenantParams;
  initial: HandoffSettingsView;
}) {
  const ids = useId();
  const [view, setView] = useState(initial);
  const [form, setForm] = useState<HandoffSettingsForm>(() => handoffSettingsForm(initial));
  const [users, setUsers] = useState<Record<string, Users>>({});
  const [busy, setBusy] = useState<'save' | 'contract' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { org, ws } = params;
  const connectionIds = view.hubspotConnections.map((c) => c.id).join(',');
  // The users of each HubSpot account, read live once for the assignee choice.
  useEffect(() => {
    let cancelled = false;
    for (const id of connectionIds ? connectionIds.split(',') : []) {
      setUsers((current) => (current[id] ? current : { ...current, [id]: { state: 'loading' } }));
      void handoffAssigneeOptionsAction({ org, ws }, id).then((result) => {
        if (cancelled) return;
        setUsers((current) => ({
          ...current,
          [id]: result.ok ? { state: 'ready', users: result.value } : { state: 'failed' },
        }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [org, ws, connectionIds]);

  const update = (patch: Partial<HandoffSettingsForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setError(null);
  };

  async function save() {
    setBusy('save');
    const result = await saveHandoffSettingsAction(params, handoffSettingsInput(form, view));
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setView(result.value);
    setForm(handoffSettingsForm(result.value));
    toast.success(COPY.saved, { description: 'Recorded on the ledger.' });
  }

  async function addContract() {
    setBusy('contract');
    const result = await addHandoffContractAction(params);
    setBusy(null);
    if (!result.ok) {
      toast.error('Contract not added', { description: result.error });
      return;
    }
    setView(result.value);
    toast.success('Contract added', { description: HANDOFF_COPY.settings.contractCreated });
  }

  const disabled = busy !== null;
  return (
    <Card role="region" aria-labelledby={`${ids}-title`}>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2 id={`${ids}-title`}>{COPY.title}</h2>
          </CardTitle>
          <CardDescription>{COPY.description}</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="grid gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-border p-3">
          <div className="grid min-w-0 gap-0.5">
            <span className="font-mono text-[13px]">{COPY.contract}</span>
            <span className="text-[12.5px] text-muted-foreground">
              {view.contractId ? COPY.contractReady : COPY.contractMissing}
            </span>
          </div>
          {view.contractId ? (
            <StatusBadge status="active" label="Added" />
          ) : (
            <Button type="button" size="sm" onClick={addContract} disabled={disabled}>
              {busy === 'contract' ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Plus aria-hidden="true" />
              )}
              {COPY.addContract}
            </Button>
          )}
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor={`${ids}-bell`}>{COPY.bell}</Label>
          <Select
            value={form.bellRole}
            onValueChange={(value) =>
              update({ bellRole: value as HandoffSettingsForm['bellRole'] })
            }
            disabled={disabled}
          >
            <SelectTrigger
              id={`${ids}-bell`}
              className="w-full max-w-[360px]"
              aria-describedby={`${ids}-bell-hint`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {bellRoleOptions().map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id={`${ids}-bell-hint`} className="text-[12.5px] text-muted-foreground">
            {COPY.bellHint}
          </p>
        </div>

        <SwitchField
          id={`${ids}-teams`}
          label={COPY.teams}
          hint={COPY.teamsHint(view.teamsChannels)}
          checked={form.teams}
          disabled={disabled}
          onChange={(teams) => update({ teams })}
        />

        <SwitchField
          id={`${ids}-hubspot`}
          label={COPY.hubspot}
          hint={view.hubspotConnections.length === 0 ? COPY.noHubspot : COPY.hubspotHint}
          checked={form.hubspot}
          disabled={disabled}
          onChange={(hubspot) => update({ hubspot })}
        />

        {form.hubspot && view.hubspotConnections.length > 0 ? (
          <div className="grid gap-4 border-border border-l-2 pl-4">
            {view.hubspotConnections.map((connection) => (
              <AssigneeField
                key={connection.id}
                id={`${ids}-assignee-${connection.id}`}
                account={connection.name}
                users={users[connection.id] ?? { state: 'loading' }}
                value={form.assignees[connection.id] ?? null}
                disabled={disabled}
                onChange={(user) =>
                  update({
                    assignees: {
                      ...form.assignees,
                      [connection.id]: user
                        ? { connectionId: connection.id, actorId: user.actorId, name: user.name }
                        : null,
                    },
                  })
                }
              />
            ))}
            <SwitchField
              id={`${ids}-comment`}
              label={COPY.comment}
              hint={COPY.teamsNote}
              checked={form.hubspotComment}
              disabled={disabled}
              onChange={(hubspotComment) => update({ hubspotComment })}
            />
          </div>
        ) : null}

        <FormAlert message={error} />
      </CardContent>
      <CardFooter className="justify-end">
        <Button type="button" onClick={save} disabled={disabled}>
          {busy === 'save' ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          {COPY.save}
        </Button>
      </CardFooter>
    </Card>
  );
}

function AssigneeField({
  id,
  account,
  users,
  value,
  disabled,
  onChange,
}: {
  id: string;
  account: string;
  users: Users;
  value: { actorId: string; name: string } | null;
  disabled: boolean;
  onChange: (user: { actorId: string; name: string } | null) => void;
}) {
  const options = users.state === 'ready' ? users.users : [];
  // A saved assignee HubSpot no longer lists stays choosable, so saving keeps it.
  const known =
    value && !options.some((u) => u.actorId === value.actorId)
      ? [...options, { actorId: value.actorId, name: value.name, email: null }]
      : options;
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{COPY.assignee(account)}</Label>
      {users.state === 'failed' ? (
        <Alert variant="warning">
          <Info aria-hidden="true" />
          <AlertDescription>
            {COPY.usersFailed}
            {value ? ` Now: ${value.name}.` : ''}
          </AlertDescription>
        </Alert>
      ) : (
        <Select
          value={value?.actorId ?? NOBODY}
          onValueChange={(next) =>
            onChange(next === NOBODY ? null : (known.find((u) => u.actorId === next) ?? null))
          }
          disabled={disabled || users.state === 'loading'}
        >
          <SelectTrigger
            id={id}
            className="w-full max-w-[360px]"
            aria-busy={users.state === 'loading'}
          >
            <SelectValue placeholder={COPY.loadUsers} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NOBODY}>{COPY.nobody}</SelectItem>
            {known.map((user) => (
              <SelectItem key={user.actorId} value={user.actorId}>
                {user.name}
                {user.email ? <span className="text-muted-foreground"> {user.email}</span> : null}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}
