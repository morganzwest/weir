// Agents > Voices (D-230): the workspace's shared reply styles and the agents on each. Every member
// reads them; roles with `agents:write` (Builder and above) create, change and delete them, and the
// services check again.

import { can } from '@weir/auth';
import { getVoicesPage } from '@weir/core';
import type { Metadata } from 'next';
import { BreadcrumbLabel } from '../../../../../components/shell/breadcrumb-label';
import { workspaceBase } from '../../../../../lib/console-nav';
import { getTenantContext } from '../../../../../server/tenant-context';
import { VoicesView } from './voices-view';

export const metadata: Metadata = { title: 'Voices' };

export default async function VoicesRoute({ params }: PageProps<'/[org]/[ws]/agents/voices'>) {
  const ctx = await getTenantContext(params);
  const page = await getVoicesPage(ctx, ctx.workspace.id);
  const { org, ws } = await params;
  return (
    <>
      <BreadcrumbLabel label="Voices" />
      <VoicesView
        params={{ org, ws }}
        base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
        workspaceId={ctx.workspace.id}
        canWrite={can(ctx, 'agents:write')}
        initialPage={page}
      />
    </>
  );
}
