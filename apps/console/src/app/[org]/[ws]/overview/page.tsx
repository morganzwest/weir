// Overview (T6.4, SPEC FR-05, prototype main-pages.md §1, D-69, D-135, D-146, D-210, D-312). The
// first Owner of a new organisation gets the setup welcome once; an empty workspace (no flows and
// no agents) gets the setup guide card; otherwise the card sits above the dashboard until setup is
// done or hidden. The server renders the dashboard for the saved view (`?view=`) and time range
// (`?range=`) in the URL, and the client view keeps it live.

import { can } from '@weir/auth';
import {
  getOverviewApprovals,
  getOverviewEvents,
  getOverviewHealth,
  getOverviewOnboarding,
  getOverviewRuns,
  getOverviewTraffic,
  getOverviewWork,
  getSetupProgress,
  listApprovals,
  parseOverviewRange,
} from '@weir/core';
import { NEEDS_A_PERSON_MAX } from '@weir/schemas';
import { PageHeader } from '@weir/ui';
import type { Metadata } from 'next';
import { workspaceBase } from '../../../../lib/console-nav';
import { parseOverviewView } from '../../../../lib/overview/dashboard';
import { getTenantContext } from '../../../../server/tenant-context';
import { SetupWelcome } from '../setup/welcome';
import { OverviewDashboard } from './overview-dashboard';
import { SetupCard } from './setup-card';

export const metadata: Metadata = { title: 'Overview' };

export default async function OverviewPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/overview'>) {
  const ctx = await getTenantContext(params);
  const base = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const query = await searchParams;
  const view = parseOverviewView(query.view);
  const range = parseOverviewRange(query.range);
  // One round trip: the onboarding check runs alongside the dashboard queries, whose results an
  // empty workspace simply discards (they are cheap on an empty workspace).
  const [setup, onboarding, traffic, work, approvals, pending, runs, events, health] =
    await Promise.all([
      getSetupProgress(ctx),
      getOverviewOnboarding(ctx),
      getOverviewTraffic(ctx),
      getOverviewWork(ctx),
      getOverviewApprovals(ctx),
      listApprovals(ctx, { tab: 'pending', limit: NEEDS_A_PERSON_MAX }),
      getOverviewRuns(ctx, { range }),
      getOverviewEvents(ctx, { range }),
      getOverviewHealth(ctx, { range }),
    ]);
  const { org, ws } = await params;
  if (onboarding.empty && ctx.role === 'owner' && !setup.welcomeSeen && setup.done === 0) {
    return (
      <SetupWelcome
        params={{ org, ws }}
        base={base}
        canSample
        firstStep={setup.next ?? 'provider'}
      />
    );
  }
  const card =
    !setup.complete && !setup.guideHidden ? (
      <SetupCard params={{ org, ws }} base={base} progress={setup} />
    ) : null;
  if (onboarding.empty && card) {
    return (
      <>
        <PageHeader
          title="Overview"
          description={`Live view of ${ctx.workspace.name}: what is coming in, what is running and what needs a person.`}
        />
        {card}
      </>
    );
  }
  return (
    <>
      {card ? <div className="mb-6">{card}</div> : null}
      <OverviewDashboard
        params={{ org, ws }}
        base={base}
        workspaceId={ctx.workspace.id}
        workspaceName={ctx.workspace.name}
        view={view}
        range={range}
        canDecide={can(ctx, 'approvals:decide')}
        initial={{ traffic, work, approvals, pending, runs, events, health }}
      />
    </>
  );
}
