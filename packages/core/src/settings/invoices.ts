// Manual invoice records (T7.9, SPEC §11, D-42, D-159): finance records each invoice with the ops
// script `pnpm --filter @weir/core invoice:record`; the Billing tab lists them. Runs inside
// withTenant() for the organisation (golden rule 1). An existing number is updated in place
// (status, amount, period, issue date), never deleted: a cancelled invoice becomes `void`.

import { isId, schema, withTenant } from '@weir/db';
import { NotFound, recordInvoiceSchema, ValidationFailed } from '@weir/schemas';
import { eq, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';

const { invoices } = schema;

/** Inserts or updates one invoice record. Returns whether it was new. */
export async function recordInvoice(input: unknown): Promise<{ created: boolean }> {
  const parsed = parseInput(recordInvoiceSchema, input, 'Check the invoice.');
  if (!isId('org', parsed.orgId)) throw new ValidationFailed('Check the invoice.', []);
  const orgId = parsed.orgId;
  return withTenant(
    { orgId, workspaceIds: [], actor: { kind: 'system', id: 'invoice:record', label: 'Finance' } },
    async (tx) => {
      const org = await tx
        .select({ id: schema.organisations.id })
        .from(schema.organisations)
        .where(eqOrg(orgId));
      if (org.length === 0) throw new NotFound('Organisation not found.');
      const values = {
        orgId,
        number: parsed.number,
        amountPence: parsed.amountPence,
        periodStart: new Date(parsed.periodStart).toISOString(),
        periodEnd: new Date(parsed.periodEnd).toISOString(),
        issuedAt: new Date(parsed.issuedAt).toISOString(),
        status: parsed.status,
      };
      const rows = await tx
        .insert(invoices)
        .values(values)
        .onConflictDoUpdate({
          target: [invoices.orgId, invoices.number],
          set: {
            amountPence: values.amountPence,
            periodStart: values.periodStart,
            periodEnd: values.periodEnd,
            issuedAt: values.issuedAt,
            status: values.status,
          },
        })
        .returning({ inserted: sqlInserted() });
      return { created: rows[0]?.inserted === true };
    },
  );
}

const eqOrg = (orgId: string) => eq(schema.organisations.id, orgId as never);
// `xmax = 0` only for a row this statement inserted.
const sqlInserted = () => sql<boolean>`(xmax = 0)`;
