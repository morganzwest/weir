'use client';

// Settings > Integrations (D-338), a HubSpot connection's CRM actions (D-243): create and update
// contacts and tickets, add notes and associate records. Turning one on makes it a connector
// contract (`hubspot.create_contact`) that agents can be granted and flows can use as a step, like
// MCP tools (D-167); its risk tier and "require approval" follow D-170. Nothing here deletes in
// HubSpot. Owners and admins only (the server action authorises).

import type { HubspotActionView, HubspotConnectionView } from '@weir/schemas';
import {
  Badge,
  RiskBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  toast,
} from '@weir/ui';
import { Loader2, TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { updateHubspotActionAction } from '../../../../../actions/integrations';
import {
  hubspotActionBlocked,
  hubspotActionScopes,
  INTEGRATIONS_COPY,
} from '../../../../../lib/developers/integrations';
import type { TenantParams } from '../../../../../server/tenant-context';

const COPY = INTEGRATIONS_COPY.hubspot.actions;
const RISK_CHOICES = ['suggested', 'low', 'medium', 'high'] as const;
type Risk = 'low' | 'medium' | 'high';
type Change = { enabled?: boolean; riskOverride?: Risk | null; requireApproval?: boolean };
const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

export function HubspotActionsSection({
  params,
  connection,
  disabled,
  onChanged,
}: {
  params: TenantParams;
  connection: HubspotConnectionView;
  /** Another change to the connection is under way. */
  disabled: boolean;
  onChanged: (connection: HubspotConnectionView) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState<string | null>(null);

  async function change(action: HubspotActionView, input: Change, done: string) {
    setBusy(action.name);
    const result = await updateHubspotActionAction(params, connection.id, action.name, input);
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not change the action', { description: result.error });
      return;
    }
    onChanged(result.value);
    toast.success(done, { description: 'Recorded on the ledger.' });
  }

  const on = connection.actions.filter((action) => action.enabled).length;
  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-2 rounded-lg border p-3">
      <div className="grid gap-0.5">
        <h4 id={`${id}-title`} className="font-semibold text-[13.5px]">
          {COPY.title}
          <span className="ml-2 font-normal text-[12.5px] text-muted-foreground">
            {on === 0 ? 'None on' : `${on} on`}
          </span>
        </h4>
        <p className="text-[12.5px] text-muted-foreground">{COPY.description}</p>
      </div>
      <ul className="grid divide-y divide-border">
        {connection.actions.map((action) => {
          const blocked = hubspotActionBlocked(action);
          const name = action.contractName ?? action.title;
          const locked = disabled || busy !== null;
          return (
            <li
              key={action.name}
              data-hubspot-action={action.name}
              className="grid gap-2 py-2.5 first:pt-1 last:pb-0 md:grid-cols-[minmax(0,1fr)_auto] md:items-start md:gap-4"
            >
              <div className="grid min-w-0 gap-0.5">
                <span className="font-medium text-[13px]">{action.title}</span>
                {action.contractName ? (
                  <span className="break-all font-mono text-[12px] text-muted-foreground">
                    {action.contractName}
                  </span>
                ) : null}
                <span className="text-[12.5px] text-muted-foreground">{action.description}</span>
                <span className="flex flex-wrap items-center gap-1">
                  <Badge variant="outline">{hubspotActionScopes(action)}</Badge>
                </span>
                {blocked ? (
                  <span className="flex items-start gap-1.5 text-[12.5px] text-warning-foreground">
                    <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
                    {blocked}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex items-center gap-2">
                  <RiskBadge risk={action.risk} />
                  <Select
                    value={action.riskOverride ?? 'suggested'}
                    disabled={locked}
                    onValueChange={(value) =>
                      void change(
                        action,
                        { riskOverride: value === 'suggested' ? null : (value as Risk) },
                        'Risk tier saved',
                      )
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-[170px]"
                      aria-label={`Risk tier of ${name}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RISK_CHOICES.map((choice) => (
                        <SelectItem key={choice} value={choice}>
                          {choice === 'suggested'
                            ? `Suggested (${capitalise(action.suggestedRisk)})`
                            : capitalise(choice)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={action.requireApproval}
                    disabled={locked}
                    aria-label={`Require approval for agents calling ${name}`}
                    onCheckedChange={(checked) =>
                      void change(
                        action,
                        { requireApproval: checked },
                        checked ? 'Approval required' : 'Approval no longer required',
                      )
                    }
                  />
                  <span className="text-[12.5px] text-muted-foreground">
                    {action.requireApproval ? 'Approval required' : 'No approval'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={action.enabled}
                    disabled={locked || blocked !== null}
                    aria-label={`Enable ${name}`}
                    onCheckedChange={(checked) =>
                      void change(
                        action,
                        { enabled: checked },
                        `${name} turned ${checked ? 'on' : 'off'}`,
                      )
                    }
                  />
                  <span className="w-6 text-[12.5px] text-muted-foreground">
                    {action.enabled ? 'On' : 'Off'}
                  </span>
                  {busy === action.name ? (
                    <Loader2
                      aria-hidden="true"
                      className="size-4 animate-spin text-muted-foreground"
                    />
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {on > 0 ? <p className="text-[12.5px] text-muted-foreground">{COPY.notGranted}</p> : null}
    </section>
  );
}
