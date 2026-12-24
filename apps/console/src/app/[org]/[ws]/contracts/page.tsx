// Contracts (T3.2, SPEC FR-30..33, prototype agents-pages §4, D-119). The server renders the rows
// with their grants, flows and 24-hour counts; the client view keeps them live and offers "New
// contract" to roles with `contracts:publish` (the service checks again).

import { can } from '@weir/auth';
import { listContractRows } from '@weir/core';
import type { Metadata } from 'next';
import { workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';
import { ContractsView } from './contracts-view';

export const metadata: Metadata = { title: 'Contracts' };

export default async function ContractsPage({ params }: PageProps<'/[org]/[ws]/contracts'>) {
  const ctx = await getTenantContext(params);
  const rows = await listContractRows(ctx, ctx.workspace.id);
  const { org, ws } = await params;
  return (
    <ContractsView
      params={{ org, ws }}
      base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
      workspaceId={ctx.workspace.id}
      canPublish={can(ctx, 'contracts:publish')}
      canCreateFlow={can(ctx, 'flows:write')}
      initialRows={rows}
    />
  );
}
