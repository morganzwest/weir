// The organisation data key store (SEC-03, ADR 0002 §4, D-116): the `org_data_keys` table behind
// the DataKeyStore contract of @weir/vault (matched structurally; this package does not import
// the vault). It only ever reads and writes wrapped keys. Each call runs in its own short
// withTenant() transaction for the organisation, so it can be used from any process (console,
// api, engine) without a workspace. A transaction-scoped advisory lock per organisation makes
// "create the first key" and "rotate" agree when two processes do it at once.

import { and, asc, eq, sql } from 'drizzle-orm';
import { appDatabase, type Tx } from './client';
import { isId, newId, type OrgId } from './ids';
import { orgDataKeys } from './schema/providers';
import { type TenantCtx, withTenant } from './tenant';

/** KEK provider IDs (ADR 0002 §4), as @weir/vault's KekProviderId. */
export type DataKeyKekProvider =
  | 'local-file'
  | 'aws-kms'
  | 'gcp-kms'
  | 'azure-keyvault'
  | 'vault-transit';

/** A wrapped data key, as @weir/vault's WrappedDek. */
export interface WrappedDataKey {
  provider: DataKeyKekProvider;
  keyRef: string;
  keyVersion?: string;
  ciphertext: Uint8Array;
}

/** One stored version, as @weir/vault's StoredDataKey. */
export interface OrgDataKey {
  version: number;
  wrapped: WrappedDataKey;
  active: boolean;
}

/** The DataKeyStore contract of @weir/vault. */
export interface OrgDataKeyStore {
  active(orgId: string): Promise<OrgDataKey | null>;
  get(orgId: string, version: number): Promise<OrgDataKey | null>;
  list(orgId: string): Promise<OrgDataKey[]>;
  createFirst(orgId: string, wrapped: WrappedDataKey): Promise<OrgDataKey>;
  rotate(orgId: string, wrapped: WrappedDataKey): Promise<OrgDataKey>;
  rewrap(
    orgId: string,
    version: number,
    wrapped: WrappedDataKey,
    previous: { provider: DataKeyKekProvider; keyRef: string },
  ): Promise<boolean>;
}

/** Raised for an organisation ID that is not a TypeID; never echoes it. */
export class DataKeyStoreError extends Error {
  readonly code = 'data_key_store';
  constructor(message: string) {
    super(message);
    this.name = 'DataKeyStoreError';
  }
}

const ACTOR = { kind: 'system', id: 'vault', label: 'Vault' } as const;

function orgCtx(orgId: string): TenantCtx {
  if (!isId('org', orgId)) throw new DataKeyStoreError('A data key needs an organisation ID.');
  return { orgId, workspaceIds: [], actor: ACTOR };
}

const columns = {
  version: orgDataKeys.version,
  status: orgDataKeys.status,
  kekProvider: orgDataKeys.kekProvider,
  kekKeyRef: orgDataKeys.kekKeyRef,
  kekKeyVersion: orgDataKeys.kekKeyVersion,
  wrappedKey: orgDataKeys.wrappedKey,
};

type Row = {
  version: number;
  status: string;
  kekProvider: string;
  kekKeyRef: string;
  kekKeyVersion: string | null;
  wrappedKey: string;
};

const toKey = (row: Row): OrgDataKey => ({
  version: row.version,
  active: row.status === 'active',
  wrapped: {
    provider: row.kekProvider as DataKeyKekProvider,
    keyRef: row.kekKeyRef,
    ...(row.kekKeyVersion === null ? {} : { keyVersion: row.kekKeyVersion }),
    ciphertext: Uint8Array.from(Buffer.from(row.wrappedKey, 'base64')),
  },
});

const wrappingColumns = (wrapped: WrappedDataKey) => ({
  kekProvider: wrapped.provider,
  kekKeyRef: wrapped.keyRef,
  kekKeyVersion: wrapped.keyVersion ?? null,
  wrappedKey: Buffer.from(wrapped.ciphertext).toString('base64'),
});

async function lockOrg(tx: Tx, orgId: OrgId): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`weir.dek:${orgId}`}))`);
}

async function activeRow(tx: Tx, orgId: OrgId): Promise<Row | undefined> {
  const [row] = await tx
    .select(columns)
    .from(orgDataKeys)
    .where(and(eq(orgDataKeys.orgId, orgId), eq(orgDataKeys.status, 'active')));
  return row;
}

async function nextVersion(tx: Tx, orgId: OrgId): Promise<number> {
  const [row] = await tx
    .select({ max: sql<number | null>`max(${orgDataKeys.version})` })
    .from(orgDataKeys)
    .where(eq(orgDataKeys.orgId, orgId));
  return Number(row?.max ?? 0) + 1;
}

async function insertKey(
  tx: Tx,
  orgId: OrgId,
  version: number,
  wrapped: WrappedDataKey,
): Promise<OrgDataKey> {
  const [row] = await tx
    .insert(orgDataKeys)
    .values({ id: newId('dek'), orgId, version, status: 'active', ...wrappingColumns(wrapped) })
    .returning(columns);
  if (!row) throw new Error('Inserting the data key returned no row.');
  return toKey(row);
}

/** The `org_data_keys` table as a DataKeyStore. */
export function orgDataKeyStore(): OrgDataKeyStore {
  return {
    async active(orgId) {
      const ctx = orgCtx(orgId);
      const row = await withTenant(ctx, (tx) => activeRow(tx, ctx.orgId));
      return row ? toKey(row) : null;
    },

    async get(orgId, version) {
      const ctx = orgCtx(orgId);
      if (!Number.isInteger(version) || version < 1) return null;
      const [row] = await withTenant(ctx, (tx) =>
        tx
          .select(columns)
          .from(orgDataKeys)
          .where(and(eq(orgDataKeys.orgId, ctx.orgId), eq(orgDataKeys.version, version))),
      );
      return row ? toKey(row) : null;
    },

    async list(orgId) {
      const ctx = orgCtx(orgId);
      const rows = await withTenant(ctx, (tx) =>
        tx
          .select(columns)
          .from(orgDataKeys)
          .where(eq(orgDataKeys.orgId, ctx.orgId))
          .orderBy(asc(orgDataKeys.version)),
      );
      return rows.map(toKey);
    },

    async createFirst(orgId, wrapped) {
      const ctx = orgCtx(orgId);
      return withTenant(ctx, async (tx) => {
        await lockOrg(tx, ctx.orgId);
        const existing = await activeRow(tx, ctx.orgId);
        if (existing) return toKey(existing);
        return insertKey(tx, ctx.orgId, await nextVersion(tx, ctx.orgId), wrapped);
      });
    },

    async rotate(orgId, wrapped) {
      const ctx = orgCtx(orgId);
      return withTenant(ctx, async (tx) => {
        await lockOrg(tx, ctx.orgId);
        await tx
          .update(orgDataKeys)
          .set({ status: 'retired', retiredAt: sql`now()` })
          .where(and(eq(orgDataKeys.orgId, ctx.orgId), eq(orgDataKeys.status, 'active')));
        return insertKey(tx, ctx.orgId, await nextVersion(tx, ctx.orgId), wrapped);
      });
    },

    async rewrap(orgId, version, wrapped, previous) {
      const ctx = orgCtx(orgId);
      const updated = await withTenant(ctx, (tx) =>
        tx
          .update(orgDataKeys)
          .set(wrappingColumns(wrapped))
          .where(
            and(
              eq(orgDataKeys.orgId, ctx.orgId),
              eq(orgDataKeys.version, version),
              eq(orgDataKeys.kekProvider, previous.provider),
              eq(orgDataKeys.kekKeyRef, previous.keyRef),
            ),
          )
          .returning({ version: orgDataKeys.version }),
      );
      return updated.length === 1;
    },
  };
}

/**
 * Organisations with a data key wrapped by any KEK other than `current`, for the re-wrap sweep
 * after a KEK change (through the org_data_key_orgs() SECURITY DEFINER function, which returns
 * organisation IDs only).
 */
export async function orgsWithDataKeysNotWrappedBy(current: {
  provider: string;
  keyRef: string;
}): Promise<OrgId[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string }>(
    'select org_id from org_data_key_orgs($1, $2)',
    [current.provider, current.keyRef],
  );
  return result.rows.map((row) => row.org_id).filter((id): id is OrgId => isId('org', id));
}
