// GET /[org]/[ws]/settings/invoices/[number]: "Download" on an invoice (FR-120, D-159, D-285).
// The PDF is drawn on request from the stored invoice row (no object storage), for Owner and
// Admin (`org:update`, as the invoice list). Another organisation's number, or a malformed one,
// is 404.

import { getInvoiceDocument } from '@weir/core';
import {
  assertSameOrigin,
  problemResponse,
  routeTenant,
} from '../../../../../../server/route-tenant';

export async function GET(
  request: Request,
  { params }: RouteContext<'/[org]/[ws]/settings/invoices/[number]'>,
) {
  try {
    assertSameOrigin(request);
    const { number, ...tenantParams } = await params;
    const ctx = await routeTenant(tenantParams);
    const doc = await getInvoiceDocument(
      {
        tenant: ctx.tenant,
        workspace: { id: ctx.workspace.id },
        role: ctx.role,
        user: { id: ctx.user.id, name: ctx.user.name },
      },
      number,
    );
    return new Response(doc.body as Uint8Array<ArrayBuffer>, {
      headers: {
        'content-type': doc.contentType,
        'content-disposition': `attachment; filename="${doc.fileName}"`,
        'content-length': String(doc.body.byteLength),
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (error) {
    return problemResponse(error);
  }
}
