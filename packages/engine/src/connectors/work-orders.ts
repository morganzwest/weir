// The `work_orders` stub connector (D-17, D-106): maintenance work orders. A create stores the
// step's fields with a new `WO-` number, status `open` and the creation time; the number comes
// from the workspace and the side-effect key, so a repeated attempt returns the same work order.

import { FixtureStore, writableFields } from './fixture-store';
import type { Connector } from './types';

/** Fields the connector owns: a step cannot set or change them. */
const OWNED = ['workOrderId', 'createdAt'] as const;

export function createWorkOrdersConnector(): Connector {
  const store = new FixtureStore();

  return {
    id: 'work_orders',
    label: 'Work orders',
    objects: ['work_order'],

    async get(request) {
      const record = store.read(request, request.key);
      return record ? { found: true, record } : { found: false, record: null };
    },

    async create(request) {
      return store.once(request, () => {
        const workOrderId = store.newId(request, 'WO-', 5);
        const record = {
          status: 'open',
          ...writableFields(request.fields, OWNED),
          workOrderId,
          createdAt: request.now.toISOString(),
        };
        store.table(request).set(workOrderId, record);
        return { found: true, record: structuredClone(record) };
      });
    },

    async update(request) {
      return store.once(request, () => {
        const table = store.table(request);
        const current = table.get(request.key);
        if (!current) return { found: false, record: null };
        const record = { ...current, ...writableFields(request.fields, OWNED) };
        table.set(request.key, record);
        return { found: true, record: structuredClone(record) };
      });
    },

    async delete(request) {
      return store.once(request, () => ({
        found: store.table(request).delete(request.key),
        record: null,
      }));
    },
  };
}
