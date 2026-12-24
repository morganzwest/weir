// `/[org]/[ws]` opens the workspace overview.

import { redirect } from 'next/navigation';
import { overviewPath } from '../../../lib/tenant-paths';
import { getTenantContext } from '../../../server/tenant-context';

export default async function WorkspacePage({ params }: PageProps<'/[org]/[ws]'>) {
  const ctx = await getTenantContext(params);
  redirect(overviewPath(ctx.org.slug, ctx.workspace.id));
}
