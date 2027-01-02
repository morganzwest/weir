import { describe, expect, it } from 'vitest';
import {
  type Connector,
  ConnectorError,
  type ConnectorRequest,
  type ConnectorResult,
  createConnectorRegistry,
} from '../connectors';
import { NOW, STEP_IDS, stepContext, stepDeps, stepNode } from '../test/step-fixtures';
import { createRecordHandler, RECORD_COPY } from './record';

/** A connector that records every request and answers from a script. */
function fakeConnector(answer: (request: ConnectorRequest) => Promise<ConnectorResult>) {
  const calls: { op: string; request: ConnectorRequest }[] = [];
  const op = (name: string) => async (request: ConnectorRequest) => {
    calls.push({ op: name, request });
    return answer(request);
  };
  const connector: Connector = {
    id: 'crm',
    label: 'CRM',
    objects: ['contact'],
    get: op('get'),
    create: op('create'),
    update: op('update'),
    delete: op('delete'),
  };
  return { connector, calls };
}

const found = (record: Record<string, unknown>) => async () => ({ found: true, record });
const missing = async () => ({ found: false, record: null });

describe('record step handler (SPEC §6.3 record, D-106)', () => {
  it('forwards the side-effect key, tenant, rendered key and fields to the connector', async () => {
    const { connector, calls } = fakeConnector(found({ contactId: 'C-1' }));
    const handler = createRecordHandler({ crm: connector });
    const node = stepNode('record', {
      connector: 'crm',
      op: 'update',
      object: 'contact',
      key: 'C-{{ event.data.n }}',
      fields: { tier: '{{ event.data.tier }}', visits: '{{ event.data.visits }}' },
    });
    const outcome = await handler.run(
      node,
      stepContext({ data: { n: 1, tier: 'gold', visits: 3 } }),
      stepDeps(2),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.op).toBe('update');
    expect(calls[0]?.request).toMatchObject({
      tenant: { orgId: STEP_IDS.org, workspaceId: STEP_IDS.ws },
      object: 'contact',
      key: 'C-1',
      fields: { tier: 'gold', visits: 3 },
      idempotencyKey: `${STEP_IDS.run}:n2:2`,
      test: false,
      now: NOW,
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { contactId: 'C-1', updated: true },
      input: { connector: 'crm', op: 'update', object: 'contact', key: 'C-1' },
    });
  });

  it('shapes the output per operation', async () => {
    const run = async (
      op: 'get' | 'create' | 'update' | 'delete',
      answer: () => Promise<ConnectorResult>,
    ) => {
      const { connector } = fakeConnector(answer);
      return createRecordHandler({ crm: connector }).run(
        stepNode('record', {
          connector: 'crm',
          op,
          object: 'contact',
          key: op === 'create' ? '' : 'C-1',
        }),
        stepContext(),
        stepDeps(),
      );
    };
    expect(await run('get', found({ a: 1 }))).toMatchObject({ output: { a: 1, found: true } });
    expect(await run('get', missing)).toMatchObject({
      kind: 'completed',
      output: { found: false },
    });
    expect(await run('create', found({ id: 'X' }))).toMatchObject({
      output: { id: 'X', created: true },
    });
    expect(await run('delete', missing)).toMatchObject({ output: { deleted: false } });
    expect(await run('update', missing)).toEqual(
      expect.objectContaining({
        kind: 'failed',
        error: RECORD_COPY.notFound('CRM', 'contact'),
        retryable: false,
      }),
    );
  });

  it('does not send a key or fields the operation does not use', async () => {
    const { connector, calls } = fakeConnector(found({}));
    const handler = createRecordHandler({ crm: connector });
    await handler.run(
      stepNode('record', {
        connector: 'crm',
        op: 'get',
        object: 'contact',
        key: '{{ event.data.id }}',
        fields: { x: 'y' },
      }),
      stepContext({ data: { id: 'C-9' } }),
      stepDeps(),
    );
    expect(calls[0]?.request.fields).toEqual({});
  });

  it('refuses unknown systems and objects, and empty keys, without retrying', async () => {
    const { connector, calls } = fakeConnector(found({}));
    const handler = createRecordHandler({ crm: connector });
    const run = (cfg: Partial<{ connector: string; object: string; key: string }>) =>
      handler.run(
        stepNode('record', { connector: 'crm', op: 'get', object: 'contact', key: 'k', ...cfg }),
        stepContext(),
        stepDeps(),
      );
    expect(await run({ connector: 'finance' })).toMatchObject({
      kind: 'failed',
      error: RECORD_COPY.unknownConnector('finance'),
      retryable: false,
    });
    expect(await run({ connector: 'constructor' })).toMatchObject({ kind: 'failed' });
    expect(await run({ object: 'invoice' })).toMatchObject({
      error: RECORD_COPY.unknownObject('CRM', 'invoice'),
      retryable: false,
    });
    expect(await run({ key: '{{ event.data.missing }}' })).toMatchObject({
      error: RECORD_COPY.emptyKey,
      retryable: false,
      logs: [{ level: 'warn', msg: 'event.data.missing was not found; used null instead.' }],
    });
    expect(calls).toHaveLength(0);
  });

  it('maps connector errors to failed attempts and unexpected errors to retries', async () => {
    const refusing = fakeConnector(async () => {
      throw new ConnectorError('CRM refused the change.', { retryable: false });
    });
    expect(
      await createRecordHandler({ crm: refusing.connector }).run(
        stepNode('record', { connector: 'crm', op: 'get', object: 'contact', key: 'k' }),
        stepContext(),
        stepDeps(),
      ),
    ).toMatchObject({ kind: 'failed', error: 'CRM refused the change.', retryable: false });
    const broken = fakeConnector(async () => {
      throw new Error('socket hang up with secret details');
    });
    const outcome = await createRecordHandler({ crm: broken.connector }).run(
      stepNode('record', { connector: 'crm', op: 'get', object: 'contact', key: 'k' }),
      stepContext(),
      stepDeps(),
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      error: RECORD_COPY.unavailable('CRM'),
      retryable: true,
    });
  });
});

describe('v1 stub connectors (D-17, D-106)', () => {
  const handler = createRecordHandler(createConnectorRegistry());

  it('looks up a PMS reservation by ID or unit with the fields the seeded flows read', async () => {
    const byId = await handler.run(
      stepNode('record', {
        connector: 'pms',
        op: 'get',
        object: 'reservation',
        key: '{{ event.data.reservationId }}',
      }),
      stepContext({ data: { reservationId: 'AA-24811' } }),
      stepDeps(),
    );
    expect(byId).toMatchObject({
      kind: 'completed',
      output: {
        found: true,
        reservationId: 'AA-24811',
        unit: 'Shoreditch 4.12',
        apartmentReady: false,
        readyAt: '12:15',
        arrival: '2026-12-05',
      },
    });
    const byUnit = await handler.run(
      stepNode('record', {
        connector: 'pms',
        op: 'get',
        object: 'reservation',
        key: 'Hoxton 1.02',
      }),
      stepContext(),
      stepDeps(),
    );
    expect(byUnit).toMatchObject({ output: { found: true, reservationId: 'AA-24871' } });
    const none = await handler.run(
      stepNode('record', { connector: 'pms', op: 'get', object: 'reservation', key: 'ZZ-1' }),
      stepContext(),
      stepDeps(),
    );
    expect(none).toMatchObject({ kind: 'completed', output: { found: false } });
  });

  it('updates a reservation once per side-effect key and keeps workspaces apart', async () => {
    const update = (time: string, attempt: number, workspaceId = STEP_IDS.ws) =>
      handler.run(
        stepNode('record', {
          connector: 'pms',
          op: 'update',
          object: 'reservation',
          key: 'AA-24830',
          fields: { arrivalTime: time },
        }),
        stepContext({ workspaceId }),
        stepDeps(attempt, 'n7'),
      );
    expect(await update('12:00', 1)).toMatchObject({
      output: { updated: true, reservationId: 'AA-24830', arrivalTime: '12:00' },
    });
    // Same key, different payload: the first answer stands and nothing changes.
    expect(await update('13:00', 1)).toMatchObject({ output: { arrivalTime: '12:00' } });
    const read = (workspaceId = STEP_IDS.ws) =>
      handler.run(
        stepNode('record', { connector: 'pms', op: 'get', object: 'reservation', key: 'AA-24830' }),
        stepContext({ workspaceId }),
        stepDeps(),
      );
    expect(await read()).toMatchObject({ output: { arrivalTime: '12:00' } });
    expect(await read(STEP_IDS.otherWs)).toMatchObject({ output: { arrivalTime: '15:00' } });
    expect(await update('14:00', 2)).toMatchObject({ output: { arrivalTime: '14:00' } });
  });

  it('refuses to change a reservation ID and to write occupancy', async () => {
    expect(
      await handler.run(
        stepNode('record', {
          connector: 'pms',
          op: 'update',
          object: 'reservation',
          key: 'AA-24830',
          fields: { reservationId: 'AA-1' },
        }),
        stepContext(),
        stepDeps(),
      ),
    ).toMatchObject({ kind: 'failed', retryable: false });
    expect(
      await handler.run(
        stepNode('record', { connector: 'pms', op: 'create', object: 'occupancy', key: '' }),
        stepContext(),
        stepDeps(),
      ),
    ).toMatchObject({ kind: 'failed', error: 'PMS occupancy is read-only.', retryable: false });
  });

  it('derives occupancy from the date in the key, the same every time', async () => {
    const get = (key: string) =>
      handler.run(
        stepNode('record', { connector: 'pms', op: 'get', object: 'occupancy', key }),
        stepContext(),
        stepDeps(),
      );
    const a = await get('2026-12-05T07:00:00.000Z');
    expect(a).toMatchObject({ output: { found: true, date: '2026-12-05' } });
    expect((await get('2026-12-05')) as { output: unknown }).toMatchObject({
      output: (a as { output: unknown }).output,
    });
    const { occupancyPercent } = (a as { output: { occupancyPercent: number } }).output;
    expect(occupancyPercent).toBeGreaterThanOrEqual(78);
    expect(occupancyPercent).toBeLessThanOrEqual(96);
    expect(await get('not a date')).toMatchObject({ output: { date: '2026-12-05' } });
  });

  it('creates a work order once per side-effect key with a stable number', async () => {
    const create = (attempt: number, connectors = createConnectorRegistry()) =>
      createRecordHandler(connectors).run(
        stepNode('record', {
          connector: 'work_orders',
          op: 'create',
          object: 'work_order',
          key: '',
          fields: { unit: '{{ event.data.unit }}', workOrderId: 'forged', severity: 'urgent' },
        }),
        stepContext({ data: { unit: 'Hoxton 1.02' } }),
        stepDeps(attempt, 'n3'),
      );
    const connectors = createConnectorRegistry();
    const first = await create(1, connectors);
    expect(first).toMatchObject({
      kind: 'completed',
      output: {
        created: true,
        status: 'open',
        unit: 'Hoxton 1.02',
        severity: 'urgent',
        createdAt: NOW.toISOString(),
      },
    });
    const id = (first as { output: { workOrderId: string } }).output.workOrderId;
    expect(id).toMatch(/^WO-\d{5}$/);
    expect(await create(1, connectors)).toEqual(first);
    // A fresh process (state lost) still answers the same number for the same key.
    expect(await create(1)).toMatchObject({ output: { workOrderId: id } });
    const second = await create(2, connectors);
    expect((second as { output: { workOrderId: string } }).output.workOrderId).not.toBe(id);
    const read = await createRecordHandler(connectors).run(
      stepNode('record', { connector: 'work_orders', op: 'get', object: 'work_order', key: id }),
      stepContext(),
      stepDeps(),
    );
    expect(read).toMatchObject({ output: { found: true, workOrderId: id } });
  });

  describe('test runs (FR-67, ADR 0009)', () => {
    const run = async (
      op: 'get' | 'create' | 'update' | 'delete',
      options: { test?: boolean; real?: boolean },
      sampleResponse?: string,
    ) => {
      const { connector, calls } = fakeConnector(found({ id: 'real' }));
      const outcome = await createRecordHandler({ crm: connector }).run(
        stepNode('record', {
          connector: 'crm',
          op,
          object: 'contact',
          key: op === 'create' ? '' : 'C-1',
          fields: { tier: 'gold' },
          ...(sampleResponse === undefined ? {} : { sampleResponse }),
        }),
        stepContext(options),
        stepDeps(),
      );
      return { outcome, calls };
    };

    it.each([
      ['create', { created: true }],
      ['update', { updated: true }],
      ['delete', { deleted: true }],
    ] as const)('records a %s instead of sending it', async (op, flag) => {
      const { outcome, calls } = await run(op, { test: true });
      expect(calls).toHaveLength(0);
      expect(outcome).toMatchObject({
        kind: 'completed',
        input: { connector: 'crm', op, object: 'contact', fields: { tier: 'gold' } },
        logs: [{ level: 'info', msg: RECORD_COPY.dryRun('CRM', op, 'contact') }],
      });
      expect((outcome as { output: unknown }).output).toEqual({ ...flag, dryRun: true });
    });

    it('returns the sample response with the fields every create has', async () => {
      const { outcome } = await run('create', { test: true }, '{ "id": "C-9" }');
      expect((outcome as { output: unknown }).output).toEqual({
        id: 'C-9',
        created: true,
        dryRun: true,
      });
    });

    it('sends reads, and sends everything when the run is for real', async () => {
      expect((await run('get', { test: true })).calls).toHaveLength(1);
      const { outcome, calls } = await run('create', { test: true, real: true }, '{ "id": "x" }');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.request.test).toBe(true);
      expect((outcome as { output: unknown }).output).toEqual({ id: 'real', created: true });
    });
  });
});
