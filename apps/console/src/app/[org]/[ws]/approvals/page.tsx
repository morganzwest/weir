// Approvals (T4.2, SPEC FR-80..84, prototype main-pages.md §7, D-135). The server renders the tab
// and the item in the URL (`?tab=decided&approval=apr_…`, so the Overview's "Review" opens an item), the
// tab counts and the selected item's detail; the client view keeps them live over the
// `approvals` topic and records decisions.

import {
  type ApprovalDetail,
  countApprovals,
  getApproval,
  listApprovalCovers,
  listApprovals,
} from '@weir/core';
import { APPROVAL_SHEET_PARAM, APPROVAL_TABS, type ApprovalTab, isWeirError } from '@weir/schemas';
import type { Metadata } from 'next';
import { nextSelection } from '../../../../lib/approvals/inbox';
import { getTenantContext } from '../../../../server/tenant-context';
import { ApprovalsView } from './approvals-view';

export const metadata: Metadata = { title: 'Approvals' };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function ApprovalsPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/approvals'>) {
  const ctx = await getTenantContext(params);
  const query = await searchParams;
  const rawTab = first(query.tab);
  const tab: ApprovalTab = (APPROVAL_TABS as readonly string[]).includes(rawTab ?? '')
    ? (rawTab as ApprovalTab)
    : 'pending';
  const requested = first(query[APPROVAL_SHEET_PARAM])?.slice(0, 100) ?? null;
  const [items, counts, covers] = await Promise.all([
    listApprovals(ctx, { tab }),
    countApprovals(ctx),
    listApprovalCovers(ctx),
  ]);
  // An item named in the URL opens even when it is not on this tab's first page.
  const selected = requested ?? nextSelection(items, null);
  let detail: ApprovalDetail | null = null;
  if (selected) {
    try {
      detail = await getApproval(ctx, selected);
    } catch (error) {
      if (!isWeirError(error) || error.code !== 'not_found') throw error;
    }
  }
  const { org, ws } = await params;

  return (
    <ApprovalsView
      params={{ org, ws }}
      base={`/${encodeURIComponent(ctx.org.slug)}/${encodeURIComponent(ctx.workspace.id)}`}
      workspaceId={ctx.workspace.id}
      timeZone={ctx.org.timeZone}
      initialTab={tab}
      initialItems={items}
      initialCounts={counts}
      initialSelected={detail ? detail.id : nextSelection(items, null)}
      initialDetail={detail}
      initialCovers={covers}
    />
  );
}
