// GET /[org]/[ws]/ledger/export?q&type: Export view (T1.9, FR-94, D-09, D-92). A streamed JSON
// Lines download of the entries matching the view's search and type, oldest first, up to the head
// at the start; `ledger.exported` is recorded before the first row is sent. A failure part-way
// aborts the response, so the browser reports a failed download instead of saving a short file.

import { exportLedgerView } from '@weir/core';
import { parseLedgerView } from '@weir/schemas';
import {
  assertSameOrigin,
  problemBody,
  problemResponse,
  routeTenant,
} from '../../../../../server/route-tenant';

/** `ledger-{workspace}-{yyyymmdd}T{hhmmss}Z.jsonl` */
function fileName(workspaceId: string, at: Date): string {
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `ledger-${workspaceId}-${stamp}.jsonl`;
}

export async function GET(request: Request, { params }: RouteContext<'/[org]/[ws]/ledger/export'>) {
  try {
    assertSameOrigin(request);
    const ctx = await routeTenant(params);
    const { q, type } = parseLedgerView(new URL(request.url).searchParams);
    const exported = await exportLedgerView(
      { tenant: ctx.tenant, role: ctx.role },
      ctx.workspace.id,
      { q, type },
    );
    const encoder = new TextEncoder();
    const lines = exported.lines();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await lines.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(next.value));
        } catch (error) {
          problemBody(error); // logs anything unexpected
          controller.error(error);
        }
      },
      async cancel() {
        await lines.return(undefined);
      },
    });
    return new Response(body, {
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="${fileName(ctx.workspace.id, new Date(exported.recorded.ts))}"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-weir-entry-count': String(exported.count),
      },
    });
  } catch (error) {
    return problemResponse(error);
  }
}
