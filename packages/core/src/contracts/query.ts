// Reading contracts (SPEC FR-30..33, D-115). Every member of a workspace may read its contracts;
// versions stay readable after a new one is published, because callers may pin them.

import {
  agentContracts,
  type ContractId,
  contracts,
  contractVersions,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  CONTRACT_COPY,
  CONTRACT_LIMITS,
  type ContractDetail,
  type ContractField,
  type ContractJsonSchema,
  type ContractSummary,
  type ContractVersionView,
  contractFieldsSchema,
  NotFound,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { assertContractAccess, assertContractId, type ContractActor } from './access';

const agentIdsColumn = sql<string[]>`coalesce((
  select array_agg(${agentContracts.agentId} order by ${agentContracts.createdAt}, ${agentContracts.agentId})
    from ${agentContracts}
   where ${agentContracts.contractId} = ${contracts.id}
), '{}')`;

const summaryColumns = {
  id: contracts.id,
  workspaceId: contracts.workspaceId,
  name: contracts.name,
  title: contractVersions.title,
  description: contractVersions.description,
  risk: contracts.risk,
  approvalPolicy: contracts.approvalPolicy,
  status: contracts.status,
  currentVersion: contracts.currentVersion,
  agentIds: agentIdsColumn,
  createdAt: contracts.createdAt,
  updatedAt: contracts.updatedAt,
};

function summaryQuery(tx: Tx) {
  return tx
    .select(summaryColumns)
    .from(contracts)
    .innerJoin(
      contractVersions,
      and(
        eq(contractVersions.contractId, contracts.id),
        eq(contractVersions.version, contracts.currentVersion),
      ),
    );
}

const versionColumns = {
  contractId: contractVersions.contractId,
  version: contractVersions.version,
  title: contractVersions.title,
  description: contractVersions.description,
  fields: contractVersions.fields,
  jsonSchema: contractVersions.jsonSchema,
  schemaHash: contractVersions.schemaHash,
  note: contractVersions.note,
  publishedBy: contractVersions.publishedBy,
  createdAt: contractVersions.createdAt,
};

type VersionRow = {
  contractId: ContractId;
  version: number;
  title: string;
  description: string;
  fields: unknown[];
  jsonSchema: Record<string, unknown>;
  schemaHash: string;
  note: string;
  publishedBy: string | null;
  createdAt: string;
};

/** CONVENTIONS §6: JSONB is parsed at the service boundary. A stored version always parses. */
function toVersionView(row: VersionRow): ContractVersionView {
  return {
    ...row,
    fields: contractFieldsSchema.parse(row.fields) as ContractField[],
    jsonSchema: row.jsonSchema as unknown as ContractJsonSchema,
  };
}

async function loadVersion(
  tx: Tx,
  contractId: ContractId,
  version: number,
): Promise<ContractVersionView | null> {
  const [row] = await tx
    .select(versionColumns)
    .from(contractVersions)
    .where(and(eq(contractVersions.contractId, contractId), eq(contractVersions.version, version)));
  return row ? toVersionView(row as VersionRow) : null;
}

/** The contract with its live version, or null. Runs inside the caller's tenant. */
export async function loadContractDetail(
  tx: Tx,
  workspaceId: WorkspaceId,
  contractId: ContractId,
): Promise<ContractDetail | null> {
  const [row] = await summaryQuery(tx).where(
    and(eq(contracts.id, contractId), eq(contracts.workspaceId, workspaceId)),
  );
  if (!row) return null;
  const current = await loadVersion(tx, contractId, row.currentVersion);
  if (!current) return null;
  return { ...(row as ContractSummary), current };
}

/** A contract with the fields of its live version (the flow builder's catalog). */
export type ContractSummaryWithFields = ContractSummary & { fields: ContractField[] };

/**
 * The workspace's contracts by name (agents-pages §4). Not paged (D-115). With `withFields` each
 * row also carries its live version's fields, read in the same query (no lookup per contract).
 */
export async function listContracts(
  reader: ContractActor,
  workspaceId: WorkspaceId,
): Promise<ContractSummary[]>;
export async function listContracts(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  options: { withFields: true },
): Promise<ContractSummaryWithFields[]>;
export async function listContracts(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  options: { withFields?: boolean } = {},
): Promise<ContractSummary[] | ContractSummaryWithFields[]> {
  assertContractAccess(reader, workspaceId);
  const { tenant } = reader;
  return span('contract.list', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      if (options.withFields) {
        const rows = await tx
          .select({ ...summaryColumns, fields: contractVersions.fields })
          .from(contracts)
          .innerJoin(
            contractVersions,
            and(
              eq(contractVersions.contractId, contracts.id),
              eq(contractVersions.version, contracts.currentVersion),
            ),
          )
          .where(eq(contracts.workspaceId, workspaceId))
          .orderBy(asc(contracts.name))
          .limit(CONTRACT_LIMITS.listMax);
        return rows.map((row) => ({
          ...(row as ContractSummary),
          fields: contractFieldsSchema.parse(row.fields) as ContractField[],
        }));
      }
      const rows = await summaryQuery(tx)
        .where(eq(contracts.workspaceId, workspaceId))
        .orderBy(asc(contracts.name))
        .limit(CONTRACT_LIMITS.listMax);
      return rows as ContractSummary[];
    }),
  );
}

/** One contract with its live version. NotFound when it is in another workspace. */
export async function getContract(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
): Promise<ContractDetail> {
  assertContractAccess(reader, workspaceId);
  assertContractId(contractId);
  const { tenant } = reader;
  return span('contract.get', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const detail = await loadContractDetail(tx, workspaceId, contractId);
      if (!detail) throw new NotFound(CONTRACT_COPY.notFound);
      return detail;
    }),
  );
}

/** The contract with this name (contract events are named after their contract), or null. */
export async function findContractByName(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  name: string,
): Promise<ContractDetail | null> {
  assertContractAccess(reader, workspaceId);
  const { tenant } = reader;
  return span('contract.find_by_name', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [row] = await tx
        .select({ id: contracts.id })
        .from(contracts)
        .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, name)));
      return row ? loadContractDetail(tx, workspaceId, row.id) : null;
    }),
  );
}

/** Every published version, newest first (agents-pages §5 Versions tab). */
export async function listContractVersions(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
): Promise<ContractVersionView[]> {
  assertContractAccess(reader, workspaceId);
  assertContractId(contractId);
  const { tenant } = reader;
  return span('contract.list_versions', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const rows = await tx
        .select(versionColumns)
        .from(contractVersions)
        .where(
          and(
            eq(contractVersions.contractId, contractId),
            eq(contractVersions.workspaceId, workspaceId),
          ),
        )
        .orderBy(desc(contractVersions.version));
      if (rows.length === 0) throw new NotFound(CONTRACT_COPY.notFound);
      return rows.map((row) => toVersionView(row as VersionRow));
    }),
  );
}

/** One published version, live or earlier (pinned callers, D-115). */
export async function getContractVersion(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  version: number,
): Promise<ContractVersionView> {
  assertContractAccess(reader, workspaceId);
  assertContractId(contractId);
  const { tenant } = reader;
  return span('contract.get_version', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [owner] = await tx
        .select({ id: contracts.id })
        .from(contracts)
        .where(and(eq(contracts.id, contractId), eq(contracts.workspaceId, workspaceId)));
      if (!owner) throw new NotFound(CONTRACT_COPY.notFound);
      const view = Number.isInteger(version) ? await loadVersion(tx, contractId, version) : null;
      if (!view) throw new NotFound(CONTRACT_COPY.versionNotFound);
      return view;
    }),
  );
}
