// Hand-offs (D-275 to D-278): conversations agents or flows handed to a person. The server renders
// the tab (`?status=`), the list and the hand-off named in the URL (`?handoff=hof_…`, where the
// bell and the Teams card link); the client view keeps the list live over the ledger topic and
// gives conversations back to the agent.

import { can } from '@weir/auth';
import { getHandoff, listHandoffs } from '@weir/core';
import { HANDOFF_SHEET_PARAM, type HandoffView, isWeirError } from '@weir/schemas';
import type { Metadata } from 'next';
import { getTenantContext } from '../../../../server/tenant-context';
import { HandoffsView, type HandoffTab } from './handoffs-view';

export const metadata: Metadata = { title: 'Hand-offs' };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
const TABS: readonly HandoffTab[] = ['open', 'returned', 'all'];

export default async function HandoffsPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/handoffs'>) {
  const ctx = await getTenantContext(params);
  const query = await searchParams;
  const rawTab = first(query.status);
  const tab: HandoffTab = TABS.includes(rawTab as HandoffTab) ? (rawTab as HandoffTab) : 'open';
  const actor = { tenant: ctx.tenant, role: ctx.role };
  const items = await listHandoffs(actor, ctx.workspace.id, tab === 'all' ? {} : { status: tab });
  const requested = first(query[HANDOFF_SHEET_PARAM])?.slice(0, 100) ?? null;
  let detail: HandoffView | null = null;
  if (requested) {
    try {
      detail = await getHandoff(actor, ctx.workspace.id, requested);
    } catch (error) {
      if (!isWeirError(error) || error.code !== 'not_found') throw error;
    }
  }
  const { org, ws } = await params;
  return (
    <HandoffsView
      params={{ org, ws }}
      base={`/${encodeURIComponent(ctx.org.slug)}/${encodeURIComponent(ctx.workspace.id)}`}
      timeZone={ctx.org.timeZone}
      initialTab={tab}
      initialItems={items}
      initialSelected={detail}
      canGiveBack={can(ctx, 'approvals:decide') || can(ctx, 'runs:operate')}
      canShadow={can(ctx, 'agents:write') && can(ctx, 'events:read')}
    />
  );
}
