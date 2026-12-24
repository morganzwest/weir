// Developers > Connections (T7.10, outbound MCP connectors): remote MCP servers whose tools agents
// and flows call as connector contracts. A static route beside `/developers/[tab]`, in the same
// rail (D-338). `?signin=` is how an OAuth sign-in came back from the callback (D-300).

import { can } from '@weir/auth';
import { listMcpConnections } from '@weir/core';
import type { Metadata } from 'next';
import { getTenantContext, type TenantParams } from '../../../../../server/tenant-context';
import { RailLayout } from '../../_components/rail-layout';
import { ConnectionsTab, type SignInNotice } from '../_components/connections-tab';

const NOTICES: readonly SignInNotice[] = [
  'connected',
  'failed',
  'cancelled',
  'expired',
  'forbidden',
];

export const metadata: Metadata = { title: 'Connections' };

export default async function ConnectionsPage({
  params,
  searchParams,
}: {
  params: Promise<TenantParams>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { org, ws } = await params;
  const { signin } = await searchParams;
  const notice = NOTICES.find((n) => n === signin) ?? null;
  const ctx = await getTenantContext(params);
  const canManage = can(ctx, 'api_keys:manage');
  return (
    <RailLayout area="developers" current="connections" params={params}>
      <ConnectionsTab
        params={{ org, ws }}
        initial={canManage ? await listMcpConnections(ctx.tenant, ctx.workspace.id) : null}
        timeZone={ctx.org.timeZone}
        notice={canManage ? notice : null}
      />
    </RailLayout>
  );
}
