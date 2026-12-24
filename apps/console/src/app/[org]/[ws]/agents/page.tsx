// Agents (T3.5, SPEC FR-40, FR-47, prototype agents-pages §1, D-120). The server renders the cards
// with their links and today's usage; the client view keeps them live and offers "New agent" to
// roles with `agents:write` (the service checks again). D-307: the Decision agents tab shows only
// while a decision engine (Jev) is set up in Settings > Model providers.

import { can } from '@weir/auth';
import { enabledDecisionEngines, listAgentRows, listJevRows } from '@weir/core';
import type { Metadata } from 'next';
import { agentsTabFromParam } from '../../../../lib/agents/decision-agents';
import { workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';
import { AgentsView } from './agents-view';

export const metadata: Metadata = { title: 'Agents' };

export default async function AgentsPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/agents'>) {
  const ctx = await getTenantContext(params);
  // D-307: decision agents show only for the engines set up in Settings > Model providers.
  const engines = await enabledDecisionEngines(ctx.tenant);
  const [rows, jev] = await Promise.all([
    listAgentRows(ctx, ctx.workspace.id),
    engines.includes('jev') ? listJevRows(ctx, ctx.workspace.id) : Promise.resolve([]),
  ]);
  const { org, ws } = await params;
  // `?tab=decision` (or the older `?tab=jev`) opens Decision agents; without an engine, Agents.
  const tab = agentsTabFromParam((await searchParams).tab, engines);
  return (
    <AgentsView
      params={{ org, ws }}
      base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
      workspaceId={ctx.workspace.id}
      canWrite={can(ctx, 'agents:write')}
      initialRows={rows}
      engines={engines}
      initialJev={jev}
      initialTab={tab}
    />
  );
}
