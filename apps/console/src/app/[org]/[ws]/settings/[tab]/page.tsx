// Settings (FR-120, D-338): one page per rail entry (`/settings/[tab]`), grouped in the rail by
// what it changes. This workspace: Integrations and Hand-offs (moved from Developers). The
// organisation: General, Workspaces, Members (members and covers, D-280), Security (two-factor
// T7.2, SSO T7.3 and SCIM T7.4, moved from General and Members), Model providers (with the
// decision engines, D-307), Usage and spend (usage, model spend D-283 and spend alerts D-284),
// and Data and privacy (T7.9, D-159). Pages that hold more than one kind of thing show one view at
// a time with `?view=` (`rail-views.ts`); the spend filters and a notification's rule still arrive
// as `?range=90&workspace=ws_…&alert=spa_…` and open the right view.

import { can } from '@weir/auth';
import {
  getHandoffSettings,
  getMonthlyUsage,
  getOrgExportStatus,
  getOrgGeneral,
  getSpendDashboard,
  hubspotInstallConfigFromEnv,
  listAircallConnections,
  listCovers,
  listDecisionEngines,
  listHubspotConnections,
  listMembers,
  listModelProviders,
  listSpendAlerts,
  listStripeConnections,
  listTeamsTargets,
  listWorkspaceCards,
  readBackupStatus,
} from '@weir/core';
import { parseSpendView } from '@weir/schemas';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { OverflowTabs } from '../../../../../components/overflow/overflow-tabs';
import { isSettingsTab, workspaceBase } from '../../../../../lib/console-nav';
import { hubspotInstallNotice } from '../../../../../lib/developers/integrations';
import { webhookBaseUrl } from '../../../../../lib/developers/webhook-signing';
import {
  BILLING_VIEWS,
  billingView,
  MEMBERS_VIEWS,
  PROVIDERS_VIEWS,
  pickView,
  type RailView,
  viewHref,
} from '../../../../../lib/rail-views';
import { getIdentity } from '../../../../../server/identity';
import { publicApiUrl } from '../../../../../server/public-api-url';
import { getTenantContext } from '../../../../../server/tenant-context';
import { RailLayout } from '../../_components/rail-layout';
import { HandoffsTab, IntegrationsTab } from '../../developers/_components/integrations-tab';
import { BackupsCard } from './backups-card';
import { CoversSection } from './covers-section';
import { DecisionEnginesSection } from './decision-engines';
import { GeneralTab } from './general-tab';
import { MembersTab } from './members-tab';
import { ModelProvidersTab } from './model-providers';
import { PrivacyTab } from './privacy-tab';
import { ScimSection } from './scim-section';
import { SpendAlertsCard } from './spend-alerts-card';
import { SpendSection } from './spend-section';
import { SsoSection } from './sso-section';
import { TwoFactorPolicySection } from './two-factor-policy-section';
import { UsageTab } from './usage-tab';
import { WorkspacesTab } from './workspaces-tab';

/** Where the server keeps its data, in the install's own words; absent unless it is set. */
const dataRegion = () => process.env.WEIR_DATA_REGION?.trim() || undefined;

export const metadata: Metadata = { title: 'Settings' };

const one = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

export default async function SettingsPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/settings/[tab]'>) {
  const { tab, org, ws } = await params;
  if (!isSettingsTab(tab)) notFound();
  const ctx = await getTenantContext(params);
  const query = await searchParams;
  const workspace = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const pageHref = `${workspace}/settings/${tab}`;
  const tenantParams = { org, ws };
  const actor = { tenant: ctx.tenant, role: ctx.role };
  const user = { id: ctx.user.id, name: ctx.user.name };
  const viewTabs = (label: string, views: readonly RailView[], current: string) => (
    <OverflowTabs
      label={label}
      current={current}
      tabs={views.map((view) => ({
        key: view.key,
        label: view.label,
        href: viewHref(pageHref, views, view.key),
      }))}
    />
  );

  let body: ReactNode = null;
  switch (tab) {
    case 'integrations': {
      const initial = can(ctx, 'api_keys:manage')
        ? await Promise.all([
            listHubspotConnections(actor, ctx.workspace.id),
            listTeamsTargets(actor, ctx.workspace.id),
            listStripeConnections(actor, ctx.workspace.id),
            listAircallConnections(actor, ctx.workspace.id),
          ]).then(([hubspot, teams, stripe, aircall]) => ({ hubspot, teams, stripe, aircall }))
        : null;
      body = (
        <IntegrationsTab
          params={tenantParams}
          initial={initial}
          hooksBaseUrl={webhookBaseUrl({
            domain: process.env.WEIR_DOMAIN,
            apiBaseUrl: publicApiUrl(),
          })}
          oauthAvailable={hubspotInstallConfigFromEnv() !== null}
          installNotice={initial ? hubspotInstallNotice(query) : null}
          timeZone={ctx.org.timeZone}
          renderedAt={Date.now()}
        />
      );
      break;
    }
    case 'handoffs':
      body = (
        <HandoffsTab
          params={tenantParams}
          initial={
            can(ctx, 'api_keys:manage') ? await getHandoffSettings(actor, ctx.workspace.id) : null
          }
        />
      );
      break;
    case 'general': {
      // ADR 0006: only on a server whose backups weirctl makes, for Owners and Admins.
      const canEdit = can(ctx, 'org:update');
      const [general, backups] = await Promise.all([
        getOrgGeneral(ctx),
        canEdit ? readBackupStatus() : null,
      ]);
      body = (
        <div className="space-y-6">
          <GeneralTab
            params={tenantParams}
            initial={general}
            canEdit={canEdit}
            dataRegion={dataRegion()}
          />
          {backups ? (
            <BackupsCard status={backups} timeZone={general.timeZone} now={new Date()} />
          ) : null}
        </div>
      );
      break;
    }
    case 'workspaces':
      body = (
        <WorkspacesTab
          params={tenantParams}
          orgSlug={ctx.org.slug}
          currentId={ctx.workspace.id}
          currentName={ctx.workspace.name}
          cards={await listWorkspaceCards(ctx)}
          canManage={can(ctx, 'workspaces:manage')}
        />
      );
      break;
    case 'members': {
      // D-280: who is away and who covers for them, for Owners and Admins.
      const canManage = can(ctx, 'members:manage');
      const view = canManage ? pickView(MEMBERS_VIEWS, one(query.view)) : 'members';
      body = (
        <>
          {canManage ? viewTabs('Members', MEMBERS_VIEWS, view) : null}
          {view === 'covers' ? (
            <CoversSection
              params={tenantParams}
              covers={await listCovers({ tenant: ctx.tenant, role: ctx.role, user })}
            />
          ) : (
            <MembersTab
              params={tenantParams}
              view={await listMembers({ tenant: ctx.tenant, role: ctx.role, user })}
              canManage={canManage}
              isOwner={ctx.role === 'owner'}
              emailConfigured={getIdentity().emailConfigured}
              now={Date.now()}
              timeZone={ctx.org.timeZone}
            />
          )}
        </>
      );
      break;
    }
    case 'security':
      // T7.2 two-factor, T7.3 SSO and T7.4 SCIM (FR-13, ADR 0003) on one page (D-338). Each
      // section checks its own permission, as it did on General and Members.
      body = (
        <div className="space-y-6">
          <TwoFactorPolicySection ctx={ctx} params={tenantParams} />
          <SsoSection ctx={ctx} params={tenantParams} />
          {can(ctx, 'scim:manage') ? <ScimSection ctx={ctx} params={tenantParams} /> : null}
        </div>
      );
      break;
    case 'providers': {
      // D-307: the engines behind decision agents (Jev) are the second view.
      const view = pickView(PROVIDERS_VIEWS, one(query.view));
      const canManage = can(ctx, 'providers:manage');
      body = (
        <>
          {viewTabs('Model providers', PROVIDERS_VIEWS, view)}
          {view === 'engines' ? (
            <DecisionEnginesSection
              params={tenantParams}
              initial={await listDecisionEngines(ctx.tenant)}
              canManage={canManage}
              agentsHref={`${workspace}/agents?tab=decision`}
            />
          ) : (
            <ModelProvidersTab
              params={tenantParams}
              initial={await listModelProviders(ctx.tenant)}
              canManage={canManage}
            />
          )}
        </>
      );
      break;
    }
    case 'billing': {
      const alert = one(query.alert);
      const view = billingView({
        view: one(query.view),
        alert,
        range: one(query.range),
        workspace: one(query.workspace),
      });
      body = (
        <>
          {viewTabs('Usage and spend', BILLING_VIEWS, view)}
          {view === 'usage' ? (
            <UsageTab monthly={await getMonthlyUsage(ctx)} />
          ) : view === 'spend' ? (
            <SpendSection
              dashboard={
                await getSpendDashboard(
                  ctx,
                  parseSpendView({ range: one(query.range), workspace: one(query.workspace) }),
                )
              }
              base={pageHref}
            />
          ) : (
            <SpendAlertsCard
              params={tenantParams}
              view={await listSpendAlerts(ctx)}
              canManage={can(ctx, 'org:update')}
              highlight={alert && /^spa_[0-9a-z]{26}$/.test(alert) ? alert : null}
              timeZone={ctx.org.timeZone}
            />
          )}
        </>
      );
      break;
    }
    case 'privacy':
      body = (
        <PrivacyTab
          params={tenantParams}
          base={workspace}
          dataRegion={dataRegion()}
          timeZone={ctx.org.timeZone}
          initialExport={await getOrgExportStatus(ctx)}
          canExport={can(ctx, 'org:export')}
        />
      );
      break;
  }

  return (
    <RailLayout area="settings" current={tab} params={params}>
      {body}
    </RailLayout>
  );
}
