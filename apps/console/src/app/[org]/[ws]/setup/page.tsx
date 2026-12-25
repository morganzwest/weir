// Setup guide (R4, approved onboarding mockup with the owner's changes, D-210): the welcome screen
// the first time, then the guided steps. Every step embeds the same forms and dialogs as its full
// page, which call the same services; this page only loads what those need and the progress,
// which @weir/core derives from real state.

import { can } from '@weir/auth';
import {
  getSetupProgress,
  listAgents,
  listContracts,
  listFlowRows,
  listKnowledgeSources,
  listMcpConnections,
  listModelProviders,
  newFlowTriggerOptions,
} from '@weir/core';
import type { Metadata } from 'next';
import { workspaceBase } from '../../../../lib/console-nav';
import { parseSetupStep } from '../../../../lib/setup/steps';
import { getIdentity } from '../../../../server/identity';
import { getTenantContext } from '../../../../server/tenant-context';
import { SetupScreen } from './setup-screen';

export const metadata: Metadata = { title: 'Set up Weir' };

export default async function SetupPage({ params, searchParams }: PageProps<'/[org]/[ws]/setup'>) {
  const ctx = await getTenantContext(params);
  const { org, ws } = await params;
  const query = await searchParams;
  const workspaceId = ctx.workspace.id;
  const abilities = {
    provider: can(ctx, 'providers:manage'),
    knowledge: can(ctx, 'knowledge:write'),
    systems: can(ctx, 'api_keys:manage'),
    contract: can(ctx, 'contracts:publish'),
    agent: can(ctx, 'agents:write'),
    flow: can(ctx, 'flows:write') && can(ctx, 'flows:publish'),
    try: can(ctx, 'events:send'),
    team: can(ctx, 'members:manage'),
    sample:
      can(ctx, 'contracts:publish') &&
      can(ctx, 'agents:write') &&
      can(ctx, 'flows:publish') &&
      can(ctx, 'api_keys:manage'),
  };
  const noOptions = { recentEvents: [], webhooks: [] };
  const [progress, providers, sources, connections, contracts, agents, flows, triggerOptions] =
    await Promise.all([
      getSetupProgress(ctx),
      listModelProviders(ctx.tenant),
      listKnowledgeSources(ctx, workspaceId),
      abilities.systems ? listMcpConnections(ctx.tenant, workspaceId) : Promise.resolve(null),
      listContracts(ctx, workspaceId).catch(() => []),
      listAgents(ctx, workspaceId).catch(() => []),
      listFlowRows(ctx, workspaceId),
      abilities.flow && can(ctx, 'events:read')
        ? newFlowTriggerOptions(ctx, workspaceId, { timeZone: ctx.org.timeZone }).catch(
            () => noOptions,
          )
        : Promise.resolve(noOptions),
    ]);
  const contractFlows = new Map(
    flows.flows
      .filter((f) => f.status === 'active' && f.trigger.kind === 'contract')
      .map((f) => [f.trigger.name, f.id] as const),
  );
  const step = parseSetupStep(query.step);
  return (
    <SetupScreen
      params={{ org, ws }}
      base={workspaceBase(ctx.org.slug, workspaceId)}
      workspaceId={workspaceId}
      workspaceName={ctx.workspace.name}
      timeZone={ctx.org.timeZone}
      initialProgress={progress}
      initialStep={step}
      welcome={!progress.welcomeSeen && step === null && query.welcome !== '0'}
      abilities={abilities}
      providers={providers}
      sources={sources.map((s) => ({ id: s.id, name: s.name, status: s.status }))}
      connections={connections}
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
      agents={agents.map((a) => ({
        id: a.id,
        name: a.name,
        status: a.status,
        subscribes: a.subscribes,
      }))}
      flows={flows.flows.map((f) => ({ id: f.id, name: f.name, status: f.status }))}
      triggerOptions={triggerOptions}
      emailConfigured={getIdentity().emailConfigured}
    />
  );
}
