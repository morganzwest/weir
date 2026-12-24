// Flow builder (T5.1, T5.2, SPEC FR-62, FR-65, prototype build-pages §3, D-143). The server loads
// the flow with its draft and `draft_revision` and the workspace's agent names for the step
// summaries; the client builder edits the draft and saves it with optimistic concurrency. The flow,
// the inspector catalog and the run figures load in parallel; metadata and the page share one
// flow read per request (React cache).

import { can } from '@weir/auth';
import { type FlowActivity, getFlow, getFlowActivity } from '@weir/core';
import { type FlowDetail, isWeirError } from '@weir/schemas';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { cache } from 'react';
import { workspaceBase } from '../../../../../lib/console-nav';
import { isApplePlatform } from '../../../../../lib/shell-prefs';
import { loadInspectorCatalog } from '../../../../../server/flow-inspector-catalog';
import { getTenantContext } from '../../../../../server/tenant-context';
import { FlowBuilder } from './flow-builder';
import { FlowNotFound } from './flow-not-found';

async function load(loader: () => Promise<FlowDetail>): Promise<FlowDetail | null> {
  try {
    return await loader();
  } catch (error) {
    if (isWeirError(error) && error.code === 'not_found') return null;
    throw error;
  }
}

/** One flow read per request, shared by generateMetadata and the page. */
const loadFlow = cache(async (org: string, ws: string, id: string) => {
  const ctx = await getTenantContext({ org, ws });
  return load(() => getFlow(ctx, ctx.workspace.id, id));
});

const NO_ACTIVITY: FlowActivity = {
  stats: { runs24h: 0, active: 0, successRate: null },
  recent: [],
  traffic: {},
  hotEdges: [],
};

export async function generateMetadata({
  params,
}: PageProps<'/[org]/[ws]/flows/[id]'>): Promise<Metadata> {
  const { org, ws, id } = await params;
  const flow = await loadFlow(org, ws, id);
  return { title: flow ? flow.name : 'Flow not found' };
}

export default async function FlowRoute({ params }: PageProps<'/[org]/[ws]/flows/[id]'>) {
  const ctx = await getTenantContext(params);
  const { org, ws, id } = await params;
  const base = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const [flow, catalog, activity, requestHeaders] = await Promise.all([
    loadFlow(org, ws, id),
    // What the inspector picks from (T5.3); lists the member cannot read are empty.
    loadInspectorCatalog(ctx, id, base),
    getFlowActivity(ctx, ctx.workspace.id, id).catch(() => NO_ACTIVITY),
    headers(),
  ]);
  if (!flow) return <FlowNotFound base={base} />;

  return (
    <FlowBuilder
      params={{ org, ws }}
      base={base}
      flow={flow}
      agents={catalog.agents.map((agent) => ({ id: agent.id, name: agent.name }))}
      catalog={{ ...catalog, flowName: flow.name }}
      activity={activity}
      canWrite={can(ctx, 'flows:write')}
      canPublish={can(ctx, 'flows:publish')}
      timeZone={ctx.org.timeZone}
      isMac={isApplePlatform(
        requestHeaders.get('user-agent'),
        requestHeaders.get('sec-ch-ua-platform'),
      )}
    />
  );
}
