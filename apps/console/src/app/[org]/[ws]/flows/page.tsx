// Flows (T5.5, SPEC FR-60, FR-69, prototype build-pages §2, D-152). The server renders the list
// with its tab counts and run figures; the client view filters, searches and keeps it live, and
// offers New flow and the row menu to roles with `flows:write` (the services check again).

import { can } from '@weir/auth';
import { listAgents, listContracts, listFlowRows, newFlowTriggerOptions } from '@weir/core';
import type { Metadata } from 'next';
import { workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';
import { FlowsView } from './flows-view';

export const metadata: Metadata = { title: 'Flows' };

export default async function FlowsPage({ params }: PageProps<'/[org]/[ws]/flows'>) {
  const ctx = await getTenantContext(params);
  const { org, ws } = await params;
  const canWrite = can(ctx, 'flows:write');
  const noOptions = { recentEvents: [], webhooks: [] };
  const [list, contracts, agents, triggerOptions] = await Promise.all([
    listFlowRows(ctx, ctx.workspace.id),
    canWrite ? listContracts(ctx, ctx.workspace.id).catch(() => []) : Promise.resolve([]),
    canWrite ? listAgents(ctx, ctx.workspace.id).catch(() => []) : Promise.resolve([]),
    canWrite && can(ctx, 'events:read')
      ? newFlowTriggerOptions(ctx, ctx.workspace.id, { timeZone: ctx.org.timeZone }).catch(
          () => noOptions,
        )
      : Promise.resolve(noOptions),
  ]);
  // The active flow each contract already starts (the dialog warns before a second one).
  const contractFlows = new Map(
    list.flows
      .filter((f) => f.status === 'active' && f.trigger.kind === 'contract')
      .map((f) => [f.trigger.name, f.id] as const),
  );
  return (
    <FlowsView
      params={{ org, ws }}
      base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
      workspaceId={ctx.workspace.id}
      canWrite={canWrite}
      initial={list}
      contracts={contracts
        .filter((c) => c.status !== 'deprecated')
        .map((c) => ({
          id: c.id,
          name: c.name,
          title: c.title,
          description: c.description,
          version: c.currentVersion,
          risk: c.risk,
          flowId: contractFlows.get(c.name) ?? null,
        }))}
      firstAgentId={agents[0]?.id ?? null}
      triggerOptions={triggerOptions}
      workspaceName={ctx.workspace.name}
      timeZone={ctx.org.timeZone}
    />
  );
}
