// Agent (T3.5, SPEC FR-40, FR-42, FR-47, prototype agents-pages §2, D-120). The server renders the
// agent, its models, grants and usage, its activity and its tests (D-287); the client view keeps
// them live and offers the actions the person's role allows (SPEC §2.1; the services check again).
// D-256: a decision agent (the Jev engine, no model) has its own view: Rules, Access,
// Subscriptions, Activity and Playground. D-307: it stays reachable while Jev is turned off in
// Model providers, with an alert and Activate unavailable.

import { can } from '@weir/auth';
import {
  getAgentActivity,
  getAgentKind,
  getAgentPage,
  getAgentTests,
  getJevPage,
  listDecisionEngines,
} from '@weir/core';
import { isWeirError } from '@weir/schemas';
import type { Metadata } from 'next';
import { cache } from 'react';
import { BreadcrumbLabel } from '../../../../../components/shell/breadcrumb-label';
import { workspaceBase } from '../../../../../lib/console-nav';
import { getTenantContext } from '../../../../../server/tenant-context';
import { AgentNotFound } from './agent-not-found';
import { AgentView } from './agent-view';
import { JevView } from './jev-view';
import { agentTab, hasPlayground, jevTab } from './tabs';

// One read per request: generateMetadata and the page share these (React `cache`).
const loadAgent = cache(async (org: string, ws: string, id: string) => {
  const ctx = await getTenantContext({ org, ws });
  const kind = await load(() => getAgentKind(ctx, ctx.workspace.id, id));
  if (kind === 'jev') {
    const page = await load(() => getJevPage(ctx, ctx.workspace.id, id));
    return page ? { kind, page, name: page.jev.name } : null;
  }
  if (kind === null) return null;
  const page = await load(() => getAgentPage(ctx, ctx.workspace.id, id));
  return page ? { kind, page, name: page.agent.name } : null;
});

async function load<T>(loader: () => Promise<T>): Promise<T | null> {
  try {
    return await loader();
  } catch (error) {
    if (isWeirError(error) && error.code === 'not_found') return null;
    throw error;
  }
}

export async function generateMetadata({
  params,
}: PageProps<'/[org]/[ws]/agents/[id]'>): Promise<Metadata> {
  const { org, ws, id } = await params;
  const loaded = await loadAgent(org, ws, id);
  return { title: loaded ? loaded.name : 'Agent not found' };
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function AgentRoute({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/agents/[id]'>) {
  const ctx = await getTenantContext(params);
  const { org, ws, id } = await params;
  const base = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const canReadRuns = can(ctx, 'runs:read');
  const [loaded, activity, tests] = await Promise.all([
    loadAgent(org, ws, id),
    canReadRuns ? load(() => getAgentActivity(ctx, ctx.workspace.id, id)) : Promise.resolve(null),
    // D-290: the Tests tab and the header's "3 of 12 tests failing".
    load(() => getAgentTests(ctx, ctx.workspace.id, id)),
  ]);
  if (!loaded || (canReadRuns && !activity)) return <AgentNotFound base={base} />;
  const tab = first((await searchParams).tab);
  const permissions = {
    write: can(ctx, 'agents:write'),
    readRuns: canReadRuns,
    sendEvents: can(ctx, 'events:send'),
    readEvents: can(ctx, 'events:read'),
  };
  if (loaded.kind === 'jev') {
    const jev = loaded.page;
    // D-309: set up before keys were needed, Jev stays on but its turns stop until a key is added.
    const engine = (await listDecisionEngines(ctx.tenant)).find((e) => e.engine === 'jev');
    const engineOn = engine !== undefined && engine.status !== 'not_set_up';
    return (
      <>
        <BreadcrumbLabel label={jev.jev.name} />
        <JevView
          params={{ org, ws }}
          base={base}
          workspaceId={ctx.workspace.id}
          timeZone={ctx.org.timeZone}
          can={permissions}
          initialPage={jev}
          initialActivity={activity}
          initialTab={jevTab(tab, hasPlayground(jev.jev.subscribes))}
          engineOn={engineOn}
          engineNeedsKey={engine?.status === 'needs_key'}
        />
      </>
    );
  }
  const page = loaded.page;
  const playground = hasPlayground(page.agent.subscribes);

  return (
    <>
      <BreadcrumbLabel label={page.agent.name} />
      <AgentView
        params={{ org, ws }}
        base={base}
        workspaceId={ctx.workspace.id}
        timeZone={ctx.org.timeZone}
        can={permissions}
        initialPage={page}
        initialActivity={activity}
        initialTests={tests}
        initialTab={agentTab(tab, playground)}
      />
    </>
  );
}
