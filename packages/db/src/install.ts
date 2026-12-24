// Whether this install already has its organisation (ADR 0004, FR-01). weir_app cannot read other
// organisations, so both questions go through SECURITY DEFINER functions (migration 0075) that
// return a boolean only.

import { sql } from 'drizzle-orm';
import { appDatabase, type Tx } from './client';

/** True when any organisation exists on this install. */
export async function installHasOrganisation(): Promise<boolean> {
  const db = await appDatabase();
  const result = await db.$client.query<{ found: boolean }>(
    'select install_has_organisation() as found',
  );
  return result.rows[0]?.found !== false;
}

/**
 * True when `tx` may create the install's organisation. Holds an install-wide lock until `tx` ends,
 * so a concurrent claim waits and then sees whether this one committed. Call it before any write.
 */
export async function claimInstall(tx: Tx): Promise<boolean> {
  const result = await tx.execute<{ claimed: boolean }>(sql`select install_claim() as claimed`);
  return result.rows[0]?.claimed === true;
}
