// `/profile` opens its first tab (D-281).

import { redirect } from 'next/navigation';
import { workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';

export default async function ProfileIndex({ params }: PageProps<'/[org]/[ws]/profile'>) {
  const ctx = await getTenantContext(params);
  redirect(`${workspaceBase(ctx.org.slug, ctx.workspace.id)}/profile/notifications`);
}
