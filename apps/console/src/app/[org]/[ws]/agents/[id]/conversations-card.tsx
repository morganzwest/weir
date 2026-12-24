'use client';

// "Conversations" on the agent's Access tab (D-355, FR-23 as amended): which HubSpot inboxes the
// agent answers, and whether it takes turns with other agents so only one of them answers each
// conversation. Live routing settings like Pause: saved by their own button, recorded on the
// ledger, and not a new agent version. View-only without `agents:write`. Inbox names are read
// live from HubSpot; when it cannot be reached the saved inboxes are still shown and kept.

import { useQuery } from '@tanstack/react-query';
import {
  AGENT_CONVERSATION_COPY,
  AGENT_CONVERSATION_LIMITS,
  type AgentConversations,
  type AgentInboxOption,
} from '@weir/schemas';
import { Button, Card, CardContent, Checkbox, Input, Label, Switch, toast } from '@weir/ui';
import { CircleAlert, Loader2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import {
  agentInboxOptionsAction,
  getAgentConversationsAction,
  setAgentConversationsAction,
} from '../../../../../actions/agents';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';

interface Values {
  allInboxes: boolean;
  inboxKeys: string[];
  takesTurns: boolean;
  turnPriority: string;
}

const valuesOf = (c: AgentConversations): Values => ({
  allInboxes: c.inboxKeys.length === 0,
  inboxKeys: c.inboxKeys,
  takesTurns: c.takesTurns,
  turnPriority: String(c.turnPriority),
});

const same = (a: Values, b: Values) =>
  a.allInboxes === b.allInboxes &&
  a.takesTurns === b.takesTurns &&
  a.turnPriority.trim() === b.turnPriority.trim() &&
  (a.allInboxes || [...a.inboxKeys].sort().join(',') === [...b.inboxKeys].sort().join(','));

/** The query key of an agent's conversation settings. */
const agentConversationsKey = (workspaceId: string, agentId: string) =>
  ['ws', workspaceId, 'agents', agentId, 'conversations'] as const;

export function ConversationsCard({
  params,
  workspaceId,
  agentId,
  agentUpdatedAt,
  canWrite,
  onSaved,
}: {
  params: TenantParams;
  workspaceId: string;
  agentId: string;
  /** The page's copy of the agent: a change elsewhere reloads the settings. */
  agentUpdatedAt: string;
  canWrite: boolean;
  /** Saving moves the agent's `updatedAt`: the page refetches so its other forms stay current. */
  onSaved: () => void;
}) {
  const ids = { priority: useId(), priorityHelp: useId(), priorityError: useId(), turns: useId() };
  const settings = useQuery({
    queryKey: [...agentConversationsKey(workspaceId, agentId), agentUpdatedAt],
    queryFn: async () => {
      const result = await getAgentConversationsAction(params, agentId);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    retry: false,
  });
  const inboxes = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'inbox-options'] as const,
    queryFn: async () => {
      const result = await agentInboxOptionsAction(params);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    retry: false,
    staleTime: 5 * 60_000,
  });

  const [saved, setSaved] = useState<AgentConversations | null>(null);
  const [values, setValues] = useState<Values | null>(null);
  const [priorityError, setPriorityError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const dirty = saved !== null && values !== null && !same(valuesOf(saved), values);

  useEffect(() => {
    if (!settings.data) return;
    if (saved && saved.updatedAt === settings.data.updatedAt) return;
    if (!dirty) {
      setSaved(settings.data);
      setValues(valuesOf(settings.data));
    }
  }, [settings.data, saved, dirty]);

  const title = 'Conversations';
  const description =
    'Which conversations this agent answers. Applies to new messages straight away and is recorded on the ledger. Not part of a version.';

  if (settings.isError) {
    return (
      <Card className="min-w-0">
        <CardHead title={title} description={description} />
        <CardContent>
          <p className="flex items-center gap-1.5 text-[13px] text-danger" role="alert">
            <CircleAlert aria-hidden="true" className="size-3.5 flex-none" />
            These settings could not be loaded.
          </p>
        </CardContent>
      </Card>
    );
  }
  if (!saved || !values) {
    return (
      <Card className="min-w-0">
        <CardHead title={title} description={description} />
        <CardContent>
          <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
            Loading
          </p>
        </CardContent>
      </Card>
    );
  }

  const disabled = !canWrite || busy;
  const options: AgentInboxOption[] = inboxes.data?.options ?? [];
  const known = new Set(options.map((o) => o.key));
  // Saved inboxes HubSpot no longer lists stay visible, so they can be removed.
  const missing = values.inboxKeys.filter((key) => !known.has(key));

  async function save() {
    if (!values || !saved || busy || !canWrite || !dirty) return;
    const priority = Number(values.turnPriority.trim());
    if (
      !Number.isInteger(priority) ||
      priority < AGENT_CONVERSATION_LIMITS.priorityMin ||
      priority > AGENT_CONVERSATION_LIMITS.priorityMax
    ) {
      setPriorityError(AGENT_CONVERSATION_COPY.priority);
      return;
    }
    setBusy(true);
    const result = await setAgentConversationsAction(params, agentId, {
      expectedUpdatedAt: saved.updatedAt,
      inboxKeys: values.allInboxes ? [] : values.inboxKeys,
      takesTurns: values.takesTurns,
      turnPriority: priority,
    });
    setBusy(false);
    if (result.ok) {
      setSaved(result.value);
      setValues(valuesOf(result.value));
      onSaved();
      toast.success(AGENT_CONVERSATION_COPY.saved, { description: 'Recorded on the ledger.' });
      return;
    }
    if (result.fieldErrors?.turnPriority) setPriorityError(result.fieldErrors.turnPriority);
    toast.error('Could not save conversations', { description: result.error });
    if (result.code === 'conflict' || result.code === 'not_found') void settings.refetch();
  }

  const toggleInbox = (key: string, on: boolean) =>
    setValues((v) =>
      v
        ? {
            ...v,
            inboxKeys: on ? [...v.inboxKeys, key] : v.inboxKeys.filter((k) => k !== key),
          }
        : v,
    );

  const inboxRow = (key: string, name: string, line: string) => {
    const id = `conv-inbox-${key.replaceAll(':', '-')}`;
    return (
      <li key={key} className="flex min-w-0 items-center gap-3 py-2">
        <Checkbox
          id={id}
          checked={values.inboxKeys.includes(key)}
          disabled={disabled}
          onCheckedChange={(on) => toggleInbox(key, on === true)}
          aria-describedby={`${id}-line`}
        />
        <div className="min-w-0 flex-1">
          <Label htmlFor={id} className="block truncate" title={name}>
            {name}
          </Label>
          <p id={`${id}-line`} className="truncate text-muted-foreground text-xs" title={line}>
            {line}
          </p>
        </div>
      </li>
    );
  };

  const others = saved.takingTurns;

  return (
    <Card className="min-w-0">
      <CardHead title={title} description={description} />
      <CardContent className="grid gap-5">
        <fieldset className="grid min-w-0 gap-2">
          <legend className="mb-1 font-medium text-sm">HubSpot inboxes it answers</legend>
          <div className="flex items-center gap-3">
            <Switch
              id="conv-all-inboxes"
              checked={values.allInboxes}
              disabled={disabled}
              onCheckedChange={(on) => setValues((v) => (v ? { ...v, allInboxes: on } : v))}
              aria-describedby="conv-all-inboxes-line"
            />
            <div className="min-w-0">
              <Label htmlFor="conv-all-inboxes">Every inbox</Label>
              <p id="conv-all-inboxes-line" className="text-muted-foreground text-xs">
                Web chat and the Playground reach this agent either way.
              </p>
            </div>
          </div>
          {values.allInboxes ? null : inboxes.isPending ? (
            <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
              <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              Loading inboxes
            </p>
          ) : options.length === 0 && missing.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              No HubSpot inboxes to choose from. Connect HubSpot in Developers.
            </p>
          ) : (
            <ul aria-label="Inboxes" className="grid grid-cols-1 divide-y">
              {options.map((o) => inboxRow(o.key, o.name, o.connection))}
              {missing.map((key) => inboxRow(key, 'Inbox no longer listed', key))}
            </ul>
          )}
          {!values.allInboxes && values.inboxKeys.length === 0 ? (
            <p className="flex items-center gap-1.5 text-[13px] text-warning" role="status">
              <CircleAlert aria-hidden="true" className="size-3.5 flex-none" />
              Choose at least one inbox, or it answers every inbox.
            </p>
          ) : null}
          {inboxes.isError || inboxes.data?.unavailable ? (
            <p className="text-[13px] text-muted-foreground" role="status">
              {AGENT_CONVERSATION_COPY.inboxesUnavailable}
            </p>
          ) : null}
        </fieldset>

        <fieldset className="grid min-w-0 gap-3">
          <legend className="mb-1 font-medium text-sm">Sharing conversations</legend>
          <div className="flex items-center gap-3">
            <Switch
              id={ids.turns}
              checked={values.takesTurns}
              disabled={disabled}
              onCheckedChange={(on) => setValues((v) => (v ? { ...v, takesTurns: on } : v))}
              aria-describedby={`${ids.turns}-line`}
            />
            <div className="min-w-0">
              <Label htmlFor={ids.turns}>Take turns with other agents</Label>
              <p id={`${ids.turns}-line`} className="text-muted-foreground text-xs">
                When several agents that take turns could answer, only one does. It keeps the
                conversation until it is handed to people or has been quiet for{' '}
                {AGENT_CONVERSATION_LIMITS.claimIdleDays} days.
              </p>
            </div>
          </div>
          {values.takesTurns ? (
            <div className="grid gap-1.5">
              <Label htmlFor={ids.priority}>Priority</Label>
              <Input
                id={ids.priority}
                inputMode="numeric"
                className="w-28"
                value={values.turnPriority}
                disabled={disabled}
                onChange={(e) => {
                  const turnPriority = e.target.value;
                  setValues((v) => (v ? { ...v, turnPriority } : v));
                  setPriorityError(undefined);
                }}
                aria-invalid={priorityError ? true : undefined}
                aria-describedby={`${ids.priorityHelp}${priorityError ? ` ${ids.priorityError}` : ''}`}
              />
              <p id={ids.priorityHelp} className="text-muted-foreground text-xs">
                New conversations go to the lowest number first.
              </p>
              {priorityError ? (
                <p id={ids.priorityError} className="text-[13px] text-danger">
                  {priorityError}
                </p>
              ) : null}
              <p className="text-[13px] text-muted-foreground">
                {others.length === 0
                  ? 'No other active agent takes turns yet.'
                  : `Takes turns with ${others
                      .map((o) => `${o.name} (priority ${o.turnPriority})`)
                      .join(', ')}.`}
              </p>
            </div>
          ) : null}
        </fieldset>

        {canWrite ? (
          <div className="flex flex-wrap items-center justify-end gap-3">
            {dirty ? (
              <span className="text-[13px] text-muted-foreground" aria-live="polite">
                Unsaved changes
              </span>
            ) : null}
            <Button
              type="button"
              variant="outline"
              disabled={busy || !dirty}
              onClick={() => {
                setValues(valuesOf(saved));
                setPriorityError(undefined);
              }}
            >
              Reset
            </Button>
            <Button type="button" onClick={() => void save()} disabled={busy || !dirty}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Save conversations
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
