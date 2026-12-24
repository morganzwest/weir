// "Download" on an invoice (FR-120, D-159, D-285): the PDF drawn on request from the stored
// invoice row, for Owner and Admin (`org:update`, as the invoice list). Reads through withTenant()
// (golden rule 1); a number outside the organisation is NotFound.

import { organisations, schema, withTenant } from '@weir/db';
import { invoiceNumberSchema, NotFound, SPEND_COPY } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq } from 'drizzle-orm';
import { invoiceFileName, invoicePdf } from './invoice-pdf';
import { check, type SettingsActor, type SettingsDeps } from './settings';

const { invoices } = schema;
const systemClock = { now: () => new Date() };

export interface InvoiceDocument {
  fileName: string;
  contentType: 'application/pdf';
  body: Uint8Array;
}

/** The invoice `number` of the actor's organisation as a PDF. */
export async function getInvoiceDocument(
  actor: SettingsActor,
  number: string,
  deps: SettingsDeps = {},
): Promise<InvoiceDocument> {
  check(actor, 'org:update');
  const parsed = invoiceNumberSchema.safeParse(number);
  if (!parsed.success) throw new NotFound(SPEND_COPY.invoiceNotFound);
  const now = (deps.clock ?? systemClock).now();
  const { orgId } = actor.tenant;
  return span('settings.invoice_document', { orgId }, () =>
    withTenant({ ...actor.tenant, workspaceIds: [] }, async (tx) => {
      const [row] = await tx
        .select({
          number: invoices.number,
          periodStart: invoices.periodStart,
          periodEnd: invoices.periodEnd,
          issuedAt: invoices.issuedAt,
          amountPence: invoices.amountPence,
          status: invoices.status,
          orgName: organisations.name,
          timeZone: organisations.timeZone,
        })
        .from(invoices)
        .innerJoin(organisations, eq(organisations.id, invoices.orgId))
        .where(and(eq(invoices.orgId, orgId), eq(invoices.number, parsed.data)))
        .limit(1);
      if (!row) throw new NotFound(SPEND_COPY.invoiceNotFound);
      return {
        fileName: invoiceFileName(row.number),
        contentType: 'application/pdf' as const,
        body: invoicePdf({ ...row, generatedAt: now.toISOString() }),
      };
    }),
  );
}
