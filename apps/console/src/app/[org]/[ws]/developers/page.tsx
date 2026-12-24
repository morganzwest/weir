// `/developers` opens the first page of the rail (`/developers/[tab]`, like `/settings/[tab]`,
// D-161, D-338).

import { redirect } from 'next/navigation';
import { DEVELOPER_TABS, workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';

export default async function DevelopersIndexPage({ params }: PageProps<'/[org]/[ws]/developers'>) {
  const ctx = await getTenantContext(params);
  redirect(
    `${workspaceBase(ctx.org.slug, ctx.workspace.id)}/developers/${DEVELOPER_TABS[0]?.key ?? 'api-keys'}`,
  );
}
