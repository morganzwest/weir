'use client';

// Access tab (prototype agents-pages §5, SPEC FR-32, FR-34, D-41, D-115, D-119): who may call the
// contract and what guards it. A switch per agent (`contracts:write`) and per API key with the
// `contracts:call` scope (`api_keys:manage`); granting a high-risk contract asks first, and
// cancelling leaves the switch off. Turning a key that can call every contract off for this one
// gives it a list, so that asks too. Other roles see the switches read-only.

import type { ContractKeyAccess, ContractPage } from '@weir/core';
import type { ApprovalTier } from '@weir/schemas';
import { Card, CardContent, RiskBadge, Switch, toast } from '@weir/ui';
import { Bot, KeyRound } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import {
  grantContractToAgentAction,
  grantContractToApiKeyAction,
  revokeContractFromAgentAction,
  revokeContractFromApiKeyAction,
} from '../../../../../actions/contracts';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../_components/card-head';
import { ConfirmDialog } from '../_components/confirm-dialog';

const VIEW_ONLY = 'You have view-only access.';

/** Workspace rule line (FR-34): which tiers need a human approval step. */
function workspaceRule(tier: ApprovalTier): string {
  const which =
    tier === 'high'
      ? 'high-risk contracts'
      : tier === 'medium'
        ? 'medium-risk and high-risk contracts'
        : 'every contract';
  return `Flows for ${which} must include a human approval step (guardrails).`;
}

type Grantee =
  | { kind: 'agent'; id: string; label: string }
  | { kind: 'key'; key: ContractKeyAccess };

type Pending = { grantee: Grantee; grant: boolean; reason: 'high_risk' | 'restrict' };

const labelOf = (grantee: Grantee) =>
  grantee.kind === 'agent' ? grantee.label : `API key ${grantee.key.name}`;
const idOf = (grantee: Grantee) => (grantee.kind === 'agent' ? grantee.id : grantee.key.id);

export function AccessTab({
  params,
  base,
  page,
  canWrite,
  canManageKeys,
  onChanged,
}: {
  params: TenantParams;
  base: string;
  page: ContractPage;
  canWrite: boolean;
  canManageKeys: boolean;
  onChanged: () => void;
}) {
  const { contract } = page;
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const deprecated = contract.status === 'deprecated';

  async function apply(grantee: Grantee, grant: boolean, confirmHighRisk: boolean) {
    const id = idOf(grantee);
    setBusy(id);
    const input = { contractId: contract.id, granteeId: id };
    const highRisk = confirmHighRisk ? { confirmHighRisk: true } : {};
    const result =
      grantee.kind === 'agent'
        ? grant
          ? await grantContractToAgentAction(params, { ...input, ...highRisk })
          : await revokeContractFromAgentAction(params, input)
        : grant
          ? await grantContractToApiKeyAction(params, { ...input, ...highRisk })
          : await revokeContractFromApiKeyAction(params, input);
    setBusy(null);
    setPending(null);
    onChanged();
    if (result.ok) {
      toast.success(grant ? 'Access granted' : 'Access revoked', {
        description: `${labelOf(grantee)} · ${contract.name}`,
      });
    } else {
      toast.error(grant ? 'Could not grant access' : 'Could not revoke access', {
        description: result.error,
      });
    }
  }

  function toggle(grantee: Grantee, grant: boolean) {
    if (grant && contract.risk === 'high') {
      setPending({ grantee, grant, reason: 'high_risk' });
    } else if (!grant && grantee.kind === 'key' && grantee.key.allContracts) {
      setPending({ grantee, grant, reason: 'restrict' });
    } else {
      void apply(grantee, grant, false);
    }
  }

  let confirm: { title: string; description: ReactNode; confirm: string } | null = null;
  if (pending?.reason === 'high_risk') {
    confirm = {
      title: 'Grant a high-risk contract?',
      description: (
        <>
          {labelOf(pending.grantee)} will be able to call{' '}
          <code className="font-mono">{contract.name}</code>. Its flow must keep a human approval
          step.
        </>
      ),
      confirm: 'Grant',
    };
  } else if (pending?.reason === 'restrict') {
    confirm = {
      title: 'Give this key a list of contracts?',
      description: (
        <>
          {labelOf(pending.grantee)} can call every active contract today. Turning off{' '}
          <code className="font-mono">{contract.name}</code> limits it to the other contracts that
          are active now, and contracts created later are not added to it.
        </>
      ),
      confirm: 'Revoke access',
    };
  }

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-4">
        <Card className="min-w-0">
          <CardHead
            title="Agents granted this contract"
            description={
              <>
                Every other agent is refused at the gateway, and the refusal is recorded.
                {canWrite ? null : <span className="mt-1 block">{VIEW_ONLY}</span>}
              </>
            }
          />
          <CardContent>
            {page.agents.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">No agents in this workspace yet.</p>
            ) : (
              <ul className="flex flex-col" aria-label="Agents">
                {page.agents.map((agent) => {
                  const label = agent.name ?? agent.id;
                  const grantee: Grantee = { kind: 'agent', id: agent.id, label };
                  return (
                    <AccessRow
                      key={agent.id}
                      icon={<Bot className="size-3.5" />}
                      agent
                      title={label}
                      mono={agent.name === null}
                      detail={agent.model ?? undefined}
                      checked={agent.granted}
                      disabled={!canWrite || busy !== null || (deprecated && !agent.granted)}
                      switchLabel={`Grant ${contract.name} to ${label}`}
                      onChange={(on) => toggle(grantee, on)}
                    />
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHead
            title="API keys that may call it"
            description={
              <>
                Keys with the <code className="font-mono">contracts:call</code> scope. A key without
                a list can call every active contract.
                {canManageKeys ? null : <span className="mt-1 block">{VIEW_ONLY}</span>}
              </>
            }
          />
          <CardContent>
            {page.apiKeys.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                No API key in this workspace has the{' '}
                <code className="font-mono">contracts:call</code> scope.
              </p>
            ) : (
              <ul className="flex flex-col" aria-label="API keys">
                {page.apiKeys.map((key) => (
                  <AccessRow
                    key={key.id}
                    icon={<KeyRound className="size-3.5" />}
                    title={key.name}
                    detail={
                      <>
                        <span className="font-mono">{key.prefix}…</span> ·{' '}
                        {key.allContracts
                          ? 'Every active contract'
                          : `${key.contractNames?.length ?? 0} ${key.contractNames?.length === 1 ? 'contract' : 'contracts'}`}
                      </>
                    }
                    checked={key.granted}
                    disabled={!canManageKeys || busy !== null || (deprecated && !key.granted)}
                    switchLabel={`Allow API key ${key.name} to call ${contract.name}`}
                    onChange={(on) => toggle({ kind: 'key', key }, on)}
                  />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
      <Card className="min-w-0 self-start">
        <CardHead title="Risk and approval" />
        <CardContent>
          <dl className="grid grid-cols-[minmax(110px,max-content)_1fr] gap-x-4 gap-y-3 text-[13px]">
            <dt className="text-muted-foreground">Risk tier</dt>
            <dd>
              <RiskBadge risk={contract.risk} />
            </dd>
            <dt className="text-muted-foreground">Approval</dt>
            <dd className="break-words">{contract.approvalPolicy}</dd>
            <dt className="text-muted-foreground">Workspace rule</dt>
            <dd>{workspaceRule(page.approvalTier)}</dd>
            <dt className="text-muted-foreground">Runs</dt>
            <dd>
              {page.flows.length === 0 ? (
                'No flow yet. Calls are recorded but nothing runs.'
              ) : (
                <ul className="flex flex-col gap-1">
                  {page.flows.map((flow) => (
                    <li key={flow.id}>
                      <Link
                        href={`${base}/flows/${encodeURIComponent(flow.id)}`}
                        className="rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {flow.name}
                      </Link>{' '}
                      <span className="text-muted-foreground">v{flow.version}</span>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </dl>
        </CardContent>
      </Card>
      {confirm && pending ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setPending(null);
          }}
          busy={busy !== null}
          title={confirm.title}
          description={confirm.description}
          confirm={confirm.confirm}
          destructive
          onConfirm={() =>
            void apply(pending.grantee, pending.grant, pending.reason === 'high_risk')
          }
        />
      ) : null}
    </div>
  );
}

function AccessRow({
  icon,
  agent = false,
  title,
  mono = false,
  detail,
  checked,
  disabled,
  switchLabel,
  onChange,
}: {
  icon: ReactNode;
  agent?: boolean;
  title: string;
  mono?: boolean;
  detail?: ReactNode;
  checked: boolean;
  disabled: boolean;
  switchLabel: string;
  onChange: (on: boolean) => void;
}) {
  return (
    <li className="flex items-center gap-3 border-b py-2.5 last:border-b-0">
      <Switch
        checked={checked}
        disabled={disabled}
        aria-label={switchLabel}
        onCheckedChange={onChange}
      />
      <span
        aria-hidden="true"
        className={
          agent
            ? 'inline-grid size-6 flex-none place-items-center rounded-lg bg-agent-bg text-agent'
            : 'inline-grid size-6 flex-none place-items-center rounded-full bg-muted text-foreground'
        }
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={mono ? 'block truncate font-mono text-[13px]' : 'block truncate text-[13.5px]'}
        >
          {title}
        </span>
        {detail ? (
          <span className="block truncate text-muted-foreground text-xs">{detail}</span>
        ) : null}
      </span>
    </li>
  );
}
