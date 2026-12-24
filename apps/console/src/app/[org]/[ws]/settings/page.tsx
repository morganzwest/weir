// `/settings` opens the first tab (CONVENTIONS §9 `/settings/[tab]`).

import { redirect } from 'next/navigation';
import { workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';

export default async function SettingsIndexPage({ params }: PageProps<'/[org]/[ws]/settings'>) {
  const ctx = await getTenantContext(params);
  redirect(`${workspaceBase(ctx.org.slug, ctx.workspace.id)}/settings/general`);
}
