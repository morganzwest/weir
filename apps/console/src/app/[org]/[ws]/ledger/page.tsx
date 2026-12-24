// Audit ledger (T1.9, FR-90..94, prototype gov-pages.md §1, D-92). The server renders the first
// page of the view in the URL; the client screen takes over search, paging, live updates, the
// entry sheet, Verify integrity and Export view, and the Data subject requests tab for roles with
// `dsar:export` (T6.2), and the Retention tab for roles with `retention:write` (T6.3).

import { can } from '@weir/auth';
import { getRetention, listLedgerEntries } from '@weir/core';
import { parseLedgerView } from '@weir/schemas';
import type { Metadata } from 'next';
import { getTenantContext } from '../../../../server/tenant-context';
import { LedgerScreen } from './_components/ledger-screen';

export const metadata: Metadata = { title: 'Audit ledger' };

export default async function LedgerPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/ledger'>) {
  const ctx = await getTenantContext(params);
  const view = parseLedgerView(await searchParams);
  // Independent reads: run together.
  const [page, retention] = await Promise.all([
    listLedgerEntries({ tenant: ctx.tenant, role: ctx.role }, ctx.workspace.id, view),
    can(ctx, 'retention:write')
      ? getRetention({ tenant: ctx.tenant, role: ctx.role, workspace: { id: ctx.workspace.id } })
      : Promise.resolve(null),
  ]);
  return (
    <LedgerScreen
      orgSlug={ctx.org.slug}
      workspaceId={ctx.workspace.id}
      timeZone={ctx.org.timeZone}
      initialView={view}
      initialPage={page}
      renderedAt={Date.now()}
      privacy={can(ctx, 'dsar:export') ? { canRedact: can(ctx, 'dsar:redact') } : null}
      retention={retention}
    />
  );
}
