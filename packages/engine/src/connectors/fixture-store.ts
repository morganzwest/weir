// In-memory record store behind the v1 stub connectors (D-17, D-106). Records are kept per
// workspace, so tenants never see each other's changes, and every write is remembered by its
// side-effect key: a repeat of the same key returns the first answer and changes nothing.
// State lives for the life of the process (a documented stub limitation); created IDs are derived
// from the workspace and the key, so even after a restart a repeated create returns the same ID.

import { createHash } from 'node:crypto';
import type { ConnectorRequest, ConnectorResult, ConnectorTenant } from './types';

/** Upper bound on remembered keys per workspace; the oldest are forgotten first. */
const MAX_REMEMBERED_KEYS = 10_000;

type Records = Map<string, Map<string, Record<string, unknown>>>;

interface Workspace {
  records: Records;
  /** Side-effect key -> the answer of the first call with it (set before the write runs). */
  answered: Map<string, Promise<ConnectorResult>>;
}

const clone = <T>(value: T): T => structuredClone(value);

type Scope = Pick<ConnectorRequest, 'tenant' | 'now'>;

export class FixtureStore {
  readonly #workspaces = new Map<string, Workspace>();
  readonly #seed: (tenant: ConnectorTenant, now: Date) => Records;

  /**
   * `seed` builds a workspace's starting records the first time the workspace is used, with the
   * clock reading of that first request.
   */
  constructor(seed: (tenant: ConnectorTenant, now: Date) => Records = () => new Map()) {
    this.#seed = seed;
  }

  #workspace(request: Scope): Workspace {
    const { tenant } = request;
    const id = `${tenant.orgId}/${tenant.workspaceId}`;
    let workspace = this.#workspaces.get(id);
    if (!workspace) {
      workspace = { records: this.#seed(tenant, request.now), answered: new Map() };
      this.#workspaces.set(id, workspace);
    }
    return workspace;
  }

  /** The records of one object in the request's workspace. */
  table(request: Scope & { object: string }): Map<string, Record<string, unknown>> {
    const { records } = this.#workspace(request);
    let table = records.get(request.object);
    if (!table) {
      table = new Map();
      records.set(request.object, table);
    }
    return table;
  }

  /** A copy of a record, or undefined. */
  read(request: Scope & { object: string }, key: string) {
    const record = this.table(request).get(key);
    return record === undefined ? undefined : clone(record);
  }

  /**
   * Runs a write once per side-effect key: a repeat returns a copy of the first answer without
   * calling `write` again.
   */
  async once(
    request: ConnectorRequest,
    write: () => ConnectorResult | Promise<ConnectorResult>,
  ): Promise<ConnectorResult> {
    const { answered } = this.#workspace(request);
    let answer = answered.get(request.idempotencyKey);
    if (!answer) {
      if (answered.size >= MAX_REMEMBERED_KEYS) {
        const oldest = answered.keys().next().value;
        if (oldest !== undefined) answered.delete(oldest);
      }
      // Remembered before it settles, so a concurrent repeat waits for the same answer. A failed
      // write is forgotten: nothing happened, so the key may try again.
      answer = Promise.resolve().then(write).then(clone);
      answered.set(request.idempotencyKey, answer);
      const pending = answer;
      pending.catch(() => {
        if (answered.get(request.idempotencyKey) === pending) {
          answered.delete(request.idempotencyKey);
        }
      });
    }
    return clone(await answer);
  }

  /**
   * A new ID for `request`'s create: `prefix` + `digits` decimal digits derived from the workspace
   * and the side-effect key; the next free number if that one is taken by another record.
   */
  newId(request: ConnectorRequest, prefix: string, digits: number): string {
    const table = this.table(request);
    const hash = createHash('sha256')
      .update(`${request.tenant.workspaceId}:${request.idempotencyKey}`)
      .digest();
    const space = 10 ** digits;
    let n = hash.readUInt32BE(0) % space;
    for (let i = 0; i < space; i += 1) {
      const id = `${prefix}${String(n).padStart(digits, '0')}`;
      if (!table.has(id)) return id;
      n = (n + 1) % space;
    }
    throw new Error('The fixture store is full.');
  }
}

/** Copies the JSON fields of a request, dropping keys the record owns. */
export function writableFields(
  fields: Readonly<Record<string, unknown>>,
  owned: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (owned.includes(name)) continue;
    Object.defineProperty(out, name, {
      value: clone(value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
