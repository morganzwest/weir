// Developers (prototype gov-pages.md §3, FR-110..113): one page per rail entry
// (`/developers/[tab]`, D-161), grouped by direction (D-338). Access: API keys (T7.6) and OAuth
// clients (D-266, moved out of the MCP server page). Into Weir: Webhooks (T7.7, D-165, at
// `https://hooks.{domain}` when WEIR_DOMAIN is set, D-13) and the MCP server (T7.8, D-164). Out of
// Weir: Connections (a static route). Build: the HTTP API (T7.6) and the SDK (§3.5, D-202) as two
// views of one page. The old HTTP API and SDK addresses redirect here (`MOVED_PAGES`).

import { can } from '@weir/auth';
import {
  getApiKeysPage,
  getFlow,
  listAgents,
  listContracts,
  listFlows,
  listMcpOAuthClients,
  listWebhooks,
  listWorkspaceCliSessions,
} from '@weir/core';
import { contractToolName } from '@weir/schemas';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { CliSessionsCard } from '../../../../../components/cli-sessions/cli-sessions-card';
import { OverflowTabs } from '../../../../../components/overflow/overflow-tabs';
import { isDeveloperTab, MOVED_PAGES, workspaceBase } from '../../../../../lib/console-nav';
import { mcpServerUrl } from '../../../../../lib/developers/mcp';
import { sdkExample } from '../../../../../lib/developers/sdk';
import { pickSdkSampleFlow } from '../../../../../lib/developers/sdk-tab';
import { webhookBaseUrl } from '../../../../../lib/developers/webhook-signing';
import { flowCode } from '../../../../../lib/flow-builder/code-view';
import { API_VIEWS, pickView, viewHref } from '../../../../../lib/rail-views';
import { withQuery } from '../../../../../lib/with-query';
import { publicApiUrl } from '../../../../../server/public-api-url';
import { getTenantContext } from '../../../../../server/tenant-context';
import { RailLayout } from '../../_components/rail-layout';
import { ApiKeysTab } from '../_components/api-keys-tab';
import { HttpApiTab } from '../_components/http-api-tab';
import { AuthorisedClients, McpTab } from '../_components/mcp-tab';
import { SdkTab, type SdkTabFlow } from '../_components/sdk-tab';
import { WebhooksTab } from '../_components/webhooks-tab';

export const metadata: Metadata = { title: 'Developers' };

type TenantContext = Awaited<ReturnType<typeof getTenantContext>>;

/** "A flow in code": a workspace flow as TypeScript, or null when there is none to read. */
async function sdkSampleFlow(ctx: TenantContext, flowsBase: string): Promise<SdkTabFlow | null> {
  try {
    const picked = pickSdkSampleFlow((await listFlows(ctx, ctx.workspace.id)).flows);
    if (!picked) return null;
    const [flow, agents] = await Promise.all([
      getFlow(ctx, ctx.workspace.id, picked.id),
      listAgents(ctx, ctx.workspace.id).catch(() => []),
    ]);
    return {
      name: flow.name,
      href: `${flowsBase}/${flow.id}`,
      code: flowCode({
        flowId: flow.id,
        name: flow.name,
        description: flow.description,
        currentVersion: flow.currentVersion,
        unpublished: flow.hasUnpublishedChanges,
        draft: flow.draft,
        agents,
        issues: [],
      }),
    };
  } catch {
    // A role that cannot read flows sees the card without a sample.
    return null;
  }
}

export default async function DevelopersPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/developers/[tab]'>) {
  const { tab, org, ws } = await params;
  const ctx = await getTenantContext(params);
  const workspace = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const query = await searchParams;
  const moved = MOVED_PAGES[`developers/${tab}`];
  if (moved !== undefined) redirect(withQuery(`${workspace}/${moved}`, query));
  if (!isDeveloperTab(tab)) notFound();
  const base = `${workspace}/developers`;
  const canManage = can(ctx, 'api_keys:manage');
  const renderedAt = Date.now();

  let body: ReactNode = null;
  switch (tab) {
    case 'api-keys':
      body = (
        <ApiKeysTab
          params={{ org, ws }}
          initial={canManage ? await getApiKeysPage(ctx, ctx.workspace.id) : null}
          timeZone={ctx.org.timeZone}
          renderedAt={renderedAt}
        />
      );
      break;
    case 'oauth-clients':
      body = (
        <div className="flex flex-col gap-6">
          <AuthorisedClients
            params={{ org, ws }}
            initial={canManage ? await listMcpOAuthClients(ctx, ctx.workspace.id) : null}
            timeZone={ctx.org.timeZone}
            renderedAt={renderedAt}
          />
          {canManage ? (
            // D-345: everyone's Weir CLI sessions in this workspace, for owners and admins.
            <CliSessionsCard
              description="People signed in to the Weir CLI in this workspace. Signing someone out ends their session on its next command."
              sessions={(await listWorkspaceCliSessions(ctx, ctx.workspace.id)).map((row) => ({
                grantId: row.grantId,
                where: row.workspaceName,
                os: row.os,
                cliVersion: row.cliVersion,
                who: row.userName,
                createdAt: row.createdAt,
                lastUsedAt: row.lastUsedAt,
                endsAt: row.endsAt,
              }))}
            />
          ) : null}
        </div>
      );
      break;
    case 'webhooks':
      body = (
        <WebhooksTab
          params={{ org, ws }}
          initial={canManage ? await listWebhooks(ctx, ctx.workspace.id) : null}
          apiBaseUrl={webhookBaseUrl({
            domain: process.env.WEIR_DOMAIN,
            apiBaseUrl: publicApiUrl(),
          })}
          workspaceId={ctx.workspace.id}
          eventsHref={`${workspace}/events`}
          timeZone={ctx.org.timeZone}
          renderedAt={renderedAt}
        />
      );
      break;
    case 'mcp':
      body = (
        <McpTab
          params={{ org, ws }}
          url={mcpServerUrl(
            { domain: process.env.WEIR_DOMAIN, apiBaseUrl: publicApiUrl() },
            ctx.workspace.id,
          )}
          contractsBase={`${workspace}/contracts`}
          tools={(await listContracts(ctx, ctx.workspace.id))
            .filter((c) => c.status === 'active')
            .map((c) => ({
              contractId: c.id,
              toolName: contractToolName(c.name),
              title: c.title,
              risk: c.risk,
            }))}
          oauthClientsHref={`${base}/oauth-clients`}
        />
      );
      break;
    case 'connections':
      // Served by the static route `developers/connections/page.tsx`.
      notFound();
      break;
    case 'api': {
      const pageHref = `${base}/api`;
      const view = pickView(API_VIEWS, Array.isArray(query.view) ? query.view[0] : query.view);
      body = (
        <>
          <OverflowTabs
            label="API and SDK"
            current={view}
            tabs={API_VIEWS.map((v) => ({
              key: v.key,
              label: v.label,
              href: viewHref(pageHref, API_VIEWS, v.key),
            }))}
          />
          {view === 'sdk' ? (
            <SdkTab
              clientExample={sdkExample(publicApiUrl())}
              flow={await sdkSampleFlow(ctx, `${workspace}/flows`)}
            />
          ) : (
            <HttpApiTab
              apiBaseUrl={publicApiUrl()}
              sdkHref={viewHref(pageHref, API_VIEWS, 'sdk')}
            />
          )}
        </>
      );
      break;
    }
  }

  return (
    <RailLayout area="developers" current={tab} params={params}>
      {body}
    </RailLayout>
  );
}
