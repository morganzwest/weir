// Record connectors (SPEC §6.3 record, §7.3, D-17, D-106): the systems a record step reads and
// writes. Every operation receives the side-effect key `runId:nodeId:firstAttempt`; a connector
// must honour it (a repeat with the same key has no further effect and answers as the first call did)
// or document why it cannot.

import type { OrgId, WorkspaceId } from '@weir/db';
import type { RecordOp } from '@weir/schemas';

/** The run's tenant: connectors keep every workspace's records apart. */
export interface ConnectorTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

export interface ConnectorRequest {
  tenant: ConnectorTenant;
  /** Lower-case object name from the step, for example `reservation`. */
  object: string;
  /** Rendered record key; empty for `create`. */
  key: string;
  /** Rendered `fields` (JSON values) for create and update; `{}` otherwise. */
  fields: Readonly<Record<string, unknown>>;
  /** `runId:nodeId:firstAttempt` (SPEC §7.3). */
  idempotencyKey: string;
  /** The run is a test run (FR-67). */
  test: boolean;
  /** Injected clock reading (CONVENTIONS §7). */
  now: Date;
  signal: AbortSignal;
}

/** What an operation found or produced. `record` is null when nothing was found. */
export interface ConnectorResult {
  found: boolean;
  record: Record<string, unknown> | null;
}

export type ConnectorOperation = (request: ConnectorRequest) => Promise<ConnectorResult>;

/** The connector interface of BUILD_PLAN T2.5: `{ get, create, update, delete }`. */
export interface Connector {
  /** The `connector` value in record step configs, for example `pms`. */
  readonly id: string;
  /** Display name used in step messages, for example `PMS`. */
  readonly label: string;
  readonly objects: readonly string[];
  get: ConnectorOperation;
  create: ConnectorOperation;
  update: ConnectorOperation;
  delete: ConnectorOperation;
}

export type ConnectorRegistry = Readonly<Record<string, Connector>>;

/**
 * A failure the connector reports. `message` is shown on the step and the run: no personal data,
 * no credentials. `retryable` says whether trying again later can succeed.
 */
export class ConnectorError extends Error {
  override readonly name = 'ConnectorError';
  readonly retryable: boolean;

  constructor(message: string, options: { retryable: boolean }) {
    super(message);
    this.retryable = options.retryable;
  }
}

/** The operation of a connector for a record step's `op`. */
export function connectorOperation(connector: Connector, op: RecordOp): ConnectorOperation {
  switch (op) {
    case 'get':
      return connector.get;
    case 'create':
      return connector.create;
    case 'update':
      return connector.update;
    case 'delete':
      return connector.delete;
  }
}
