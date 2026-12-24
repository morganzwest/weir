// GET /[org]/[ws]/ledger/entries?q&type&before&after: one page of the Entries table as JSON
// (T1.9, FR-90). The page's first render reads the same service directly; this route serves
// search, type, paging and live refreshes after that.

import { listLedgerEntries } from '@weir/core';
import { parseLedgerView } from '@weir/schemas';
import { assertSameOrigin, problemResponse, routeTenant } from '../../../../../server/route-tenant';

export async function GET(
  request: Request,
  { params }: RouteContext<'/[org]/[ws]/ledger/entries'>,
) {
  try {
    assertSameOrigin(request);
    const ctx = await routeTenant(params);
    const view = parseLedgerView(new URL(request.url).searchParams);
    const page = await listLedgerEntries(
      { tenant: ctx.tenant, role: ctx.role },
      ctx.workspace.id,
      view,
    );
    return Response.json(page, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return problemResponse(error);
  }
}
