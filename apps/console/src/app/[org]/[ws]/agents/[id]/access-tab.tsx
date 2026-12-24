'use client';

// Access and knowledge tab (prototype agents-pages §2.5, SPEC FR-32, FR-40, D-120): the contracts
// it may call, the knowledge it can read and the events it listens to, edited here and saved as
// one set by "Save access" with the copy the edit started from. Newly granting a high-risk
// contract asks first (agents#12). A deprecated contract can be kept or revoked, not newly granted.
// View-only without `agents:write`.

import type { AgentPage } from '@weir/core';
import { AGENT_COPY, type AgentDetail, agentEventNameSchema } from '@weir/schemas';
import { Badge, Button, Card, CardContent, Input, Label, RiskBadge, Switch, toast } from '@weir/ui';
import { Loader2, Plus, X, Zap } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react';
import { setAgentAccessAction } from '../../../../../actions/agents';
import {
  type AccessValues,
  accessChanges,
  newlyGrantedHighRisk,
} from '../../../../../lib/agents/form';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { ChangeNote, noteOf } from '../_components/change-note';

const accessOf = (agent: AgentDetail): AccessValues => ({
  contractIds: agent.contracts.map((c) => c.id),
  knowledgeSourceIds: agent.knowledgeSourceIds,
  subscribes: agent.subscribes,
});

function sourceLine(kind: string, plugin: string | null, chunks: number | null): string {
  const what =
    kind === 'plugin'
      ? `Plugin: ${plugin ?? ''}`
      : kind === 'live'
        ? `Live retrieval tool: ${plugin ?? ''}`
        : 'Uploaded documents';
  return chunks === null ? what : `${what} · ${chunks.toLocaleString('en-GB')} chunks`;
}

export function AccessTab({
  params,
  base,
  page,
  canWrite,
  onSaved,
  onStale,
  connectorTools,
}: {
  params: TenantParams;
  base: string;
  page: AgentPage;
  canWrite: boolean;
  onSaved: (agent: AgentDetail) => void;
  onStale: () => void;
  /** The connector tools card (T7.10): inside the grid, above the save bar. */
  connectorTools?: ReactNode;
}) {
  const { agent } = page;
  const ids = { event: useId(), eventError: useId(), viewOnly: useId() };
  const [saved, setSaved] = useState<AgentDetail>(agent);
  const [values, setValues] = useState<AccessValues>(() => accessOf(agent));
  const [eventName, setEventName] = useState('');
  const [eventError, setEventError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [confirmRisk, setConfirmRisk] = useState<string[] | null>(null);
  const [note, setNote] = useState('');
  const dirty = accessChanges(accessOf(saved), values);

  useEffect(() => {
    if (agent.updatedAt === saved.updatedAt) return;
    if (!dirty) {
      setSaved(agent);
      setValues(accessOf(agent));
    }
  }, [agent, saved.updatedAt, dirty]);

  const savedIds = accessOf(saved).contractIds;
  // Deprecated contracts show only while granted (they can be revoked, never newly granted).
  const contracts = page.contracts.filter((c) => c.status === 'active' || savedIds.includes(c.id));
  const toggle = (key: 'contractIds' | 'knowledgeSourceIds', id: string, on: boolean) =>
    setValues((v) => ({
      ...v,
      [key]: on ? [...v[key], id] : v[key].filter((x) => x !== id),
    }));

  function addEvent(e: FormEvent) {
    e.preventDefault();
    const name = eventName.trim();
    if (!agentEventNameSchema.safeParse(name).success) {
      setEventError(AGENT_COPY.listensTo);
      return;
    }
    if (!values.subscribes.includes(name)) {
      setValues((v) => ({ ...v, subscribes: [...v.subscribes, name] }));
    }
    setEventName('');
    setEventError(undefined);
  }

  async function save(confirmHighRisk: boolean) {
    setBusy(true);
    const result = await setAgentAccessAction(params, agent.id, {
      expectedUpdatedAt: saved.updatedAt,
      ...values,
      ...(confirmHighRisk ? { confirmHighRisk: true } : {}),
      ...noteOf(note),
    });
    setBusy(false);
    setConfirmRisk(null);
    if (result.ok) {
      setNote('');
      setSaved(result.value);
      setValues(accessOf(result.value));
      onSaved(result.value);
      toast.success('Access saved', { description: 'Recorded on the ledger.' });
      return;
    }
    toast.error('Could not save access', { description: result.error });
    if (result.code === 'conflict' || result.code === 'not_found') onStale();
  }

  function submit() {
    if (busy || !canWrite || !dirty) return;
    const risky = newlyGrantedHighRisk(savedIds, values.contractIds, page.contracts);
    if (risky.length > 0) {
      setConfirmRisk(risky);
      return;
    }
    void save(false);
  }

  const disabled = !canWrite || busy;

  return (
    <div className="grid gap-4">
      {canWrite ? null : (
        <p id={ids.viewOnly} className="text-[13px] text-muted-foreground">
          {AGENT_COPY.viewOnly}
        </p>
      )}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <CardHead
            title="Contracts it may call"
            description="The only way this agent can make anything happen. Exposed to the model as tools."
          />
          <CardContent>
            {contracts.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                No contracts yet.{' '}
                <Link className="underline" href={`${base}/contracts`}>
                  Create one.
                </Link>
              </p>
            ) : (
              <ul className="grid grid-cols-1 divide-y">
                {contracts.map((contract) => {
                  const id = `access-ctr-${contract.id}`;
                  return (
                    <li key={contract.id} className="flex min-w-0 items-center gap-3 py-2.5">
                      <Switch
                        id={id}
                        checked={values.contractIds.includes(contract.id)}
                        disabled={disabled}
                        onCheckedChange={(on) => toggle('contractIds', contract.id, on)}
                        aria-describedby={`${id}-line`}
                      />
                      <div className="min-w-0 flex-1">
                        <Label htmlFor={id} className="flex flex-wrap items-baseline gap-1.5">
                          <code
                            className="block min-w-0 max-w-full truncate font-mono text-[13px]"
                            title={contract.name}
                          >
                            {contract.name}
                          </code>
                          <span className="font-normal text-muted-foreground text-xs">
                            v{contract.version}
                          </span>
                          {contract.status === 'active' ? null : (
                            <Badge variant="secondary">Deprecated</Badge>
                          )}
                        </Label>
                        <p
                          id={`${id}-line`}
                          className="truncate text-muted-foreground text-xs"
                          title={`${contract.title} · approval: ${contract.approvalPolicy}`}
                        >
                          {contract.title} · approval: {contract.approvalPolicy}
                        </p>
                      </div>
                      <RiskBadge risk={contract.risk} className="flex-none" />
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <div className="grid min-w-0 grid-cols-1 gap-4">
          <Card className="min-w-0">
            <CardHead
              title="Knowledge it can read"
              description="Retrieved chunks are recorded with every decision."
            />
            <CardContent>
              {page.knowledge.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">No knowledge sources.</p>
              ) : (
                <ul className="grid grid-cols-1 divide-y">
                  {page.knowledge.map((source) => {
                    const id = `access-ks-${source.id}`;
                    return (
                      <li key={source.id} className="flex min-w-0 items-center gap-3 py-2.5">
                        <Switch
                          id={id}
                          checked={values.knowledgeSourceIds.includes(source.id)}
                          disabled={disabled}
                          onCheckedChange={(on) => toggle('knowledgeSourceIds', source.id, on)}
                          aria-describedby={`${id}-line`}
                        />
                        <div className="min-w-0 flex-1">
                          <Label htmlFor={id} className="block truncate">
                            {source.name}
                          </Label>
                          <p id={`${id}-line`} className="truncate text-muted-foreground text-xs">
                            {sourceLine(source.kind, source.plugin, source.chunkCount)}
                          </p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="min-w-0">
            <CardHead title="Listens to" description="Events that start a turn for this agent" />
            <CardContent className="grid gap-3">
              {values.subscribes.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">Only used inside flows.</p>
              ) : (
                <ul aria-label="Events it listens to" className="flex flex-wrap gap-1.5">
                  {values.subscribes.map((name) => (
                    <li key={name}>
                      <Badge
                        variant="outline"
                        className="gap-1 py-0.5 pr-0.5 font-mono font-normal"
                      >
                        <Zap aria-hidden="true" />
                        {name}
                        {canWrite ? (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Stop listening to ${name}`}
                            onClick={() =>
                              setValues((v) => ({
                                ...v,
                                subscribes: v.subscribes.filter((x) => x !== name),
                              }))
                            }
                            className="ml-0.5 inline-flex size-5 items-center justify-center rounded-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-8"
                          >
                            <X aria-hidden="true" className="size-3" />
                          </button>
                        ) : null}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
              {canWrite ? (
                <form onSubmit={addEvent} noValidate className="grid gap-1.5">
                  <div className="flex gap-2">
                    <Input
                      aria-label="Event to listen to"
                      id={ids.event}
                      className="font-mono"
                      placeholder="event.name"
                      value={eventName}
                      disabled={busy}
                      onChange={(e) => {
                        setEventName(e.target.value);
                        setEventError(undefined);
                      }}
                      aria-invalid={eventError ? true : undefined}
                      aria-describedby={eventError ? ids.eventError : undefined}
                    />
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      className="h-9"
                      disabled={busy}
                    >
                      <Plus aria-hidden="true" />
                      Add
                    </Button>
                  </div>
                  {eventError ? (
                    <p id={ids.eventError} className="text-[13px] text-danger">
                      {eventError}
                    </p>
                  ) : null}
                </form>
              ) : null}
            </CardContent>
          </Card>
          {connectorTools}
        </div>
      </div>
      {canWrite ? (
        <div className="flex flex-wrap items-end justify-end gap-3">
          {dirty ? (
            <ChangeNote
              value={note}
              onChange={setNote}
              disabled={busy}
              className="mr-auto w-full sm:w-auto sm:min-w-64 sm:flex-1"
            />
          ) : null}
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
              setValues(accessOf(saved));
              setNote('');
            }}
          >
            Reset
          </Button>
          <Button type="button" onClick={submit} disabled={busy || !dirty} aria-disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save access
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmRisk !== null}
        onOpenChange={(open) => !open && setConfirmRisk(null)}
        busy={busy}
        title="Grant a high-risk contract?"
        description={
          <>
            <code className="font-mono">{(confirmRisk ?? []).join(', ')}</code> can move money or
            change bookings. Make sure its flow has a human approval step before any side effect.
          </>
        }
        confirm="Grant access"
        destructive
        onConfirm={() => void save(true)}
      />
    </div>
  );
}
