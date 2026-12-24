// GET /[org]/[ws]/ledger/entries/{seq}: one entry with its payload and per-entry verification,
// for the entry sheet (T1.9, FR-93).

import { getLedgerEntry } from '@weir/core';
import { NotFound } from '@weir/schemas';
import {
  assertSameOrigin,
  problemResponse,
  routeTenant,
} from '../../../../../../server/route-tenant';

export async function GET(
  request: Request,
  { params }: RouteContext<'/[org]/[ws]/ledger/entries/[seq]'>,
) {
  try {
    assertSameOrigin(request);
    const { seq: raw, ...tenantParams } = await params;
    const ctx = await routeTenant(tenantParams);
    const seq = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(seq)) throw new NotFound('Ledger entry not found.');
    const detail = await getLedgerEntry(
      { tenant: ctx.tenant, role: ctx.role },
      ctx.workspace.id,
      seq,
    );
    return Response.json(detail, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return problemResponse(error);
  }
}
