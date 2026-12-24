// Developers > Integrations moved to Settings > This workspace > Integrations and Hand-offs
// (D-338). Old links, bookmarks and HubSpot installs that started before the move land here and go
// on with their query string (`?hubspot=connected&connection=…`).

import { redirect } from 'next/navigation';
import { MOVED_PAGES, workspaceBase } from '../../../../../lib/console-nav';
import { withQuery } from '../../../../../lib/with-query';
import { getTenantContext, type TenantParams } from '../../../../../server/tenant-context';

export default async function IntegrationsMovedPage({
  params,
  searchParams,
}: {
  params: Promise<TenantParams>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await getTenantContext(params);
  const target = `${workspaceBase(ctx.org.slug, ctx.workspace.id)}/${MOVED_PAGES['developers/integrations']}`;
  redirect(withQuery(target, await searchParams));
}
