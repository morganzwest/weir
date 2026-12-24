// The `pms` stub connector (D-17, D-102, D-106): reservations and occupancy of the reference tenant,
// over fixtures. Reservations carry the fields the seeded flows read (`unit`, `apartmentReady`,
// `readyAt`). Lookups take a reservation ID or a unit (the late checkout flow asks for the next
// arrival in a unit). Occupancy is read-only and derived from the workspace and the date.

import { createHash } from 'node:crypto';
import { FixtureStore, writableFields } from './fixture-store';
import { type Connector, ConnectorError, type ConnectorRequest } from './types';

/** Prototype guests (sim-engine §8.10): name, reservation, unit, nights, ready, ready at. */
const GUESTS: readonly (readonly [string, string, string, number, boolean, string | null])[] = [
  ['Amelia Hart', 'AA-24811', 'Shoreditch 4.12', 3, false, '12:15'],
  ['Jonas Weber', 'AA-24830', 'Shoreditch 2.03', 2, true, null],
  ['Sofia Russo', 'AA-24847', 'Old Street 6.01', 4, false, '13:30'],
  ['Kwame Mensah', 'AA-24852', 'Old Street 3.07', 1, true, null],
  ['Hannah Cole', 'AA-24866', 'Shoreditch 5.05', 5, false, '14:00'],
  ['Diego Alvarez', 'AA-24871', 'Hoxton 1.02', 2, true, null],
  ['Mei Lin', 'AA-24879', 'Hoxton 2.11', 3, false, '12:45'],
  ['Oliver Grant', 'AA-24890', 'Old Street 7.04', 6, true, null],
  ['Fatima Noor', 'AA-24902', 'Shoreditch 3.09', 2, false, '13:00'],
  ['Lucas Moreau', 'AA-24915', 'Hoxton 4.06', 4, true, null],
  ['Freja Nielsen', 'NA-11802', 'Nørrebro 2.4', 3, true, null],
  ['Mads Larsen', 'NA-11815', 'Vesterbro 1.1', 2, false, '12:30'],
  ['Ida Hansen', 'NA-11829', 'Østerbro 3.2', 5, true, null],
  ['Elias Berg', 'NA-11840', 'Vesterbro 4.3', 1, false, '14:15'],
];

const DAY_MS = 86_400_000;
const isoDate = (date: Date) => date.toISOString().slice(0, 10);

/** Reservations arrive on the day the workspace first uses the stub (dates follow the clock). */
function reservations(now: Date): Map<string, Record<string, unknown>> {
  const table = new Map<string, Record<string, unknown>>();
  for (const [guestName, reservationId, unit, nights, apartmentReady, readyAt] of GUESTS) {
    table.set(reservationId, {
      reservationId,
      guestName,
      unit,
      arrival: isoDate(now),
      departure: isoDate(new Date(now.getTime() + nights * DAY_MS)),
      nights,
      arrivalTime: '15:00',
      channel: 'whatsapp',
      status: 'confirmed',
      apartmentReady,
      readyAt,
    });
  }
  return table;
}

function occupancy(request: ConnectorRequest): Record<string, unknown> {
  const date = /^\d{4}-\d{2}-\d{2}/.test(request.key)
    ? request.key.slice(0, 10)
    : isoDate(request.now);
  const hash = createHash('sha256').update(`${request.tenant.workspaceId}:${date}`).digest();
  const pick = (offset: number, min: number, max: number) =>
    min + ((hash[offset] ?? 0) % (max - min + 1));
  return {
    date,
    occupancyPercent: pick(0, 78, 96),
    arrivals: pick(1, 3, 14),
    departures: pick(2, 2, 12),
    openFaults: pick(3, 0, 5),
  };
}

const RESERVATION_OWNED = ['reservationId'] as const;

export function createPmsConnector(): Connector {
  const store = new FixtureStore((_tenant, now) => new Map([['reservation', reservations(now)]]));

  const readOnly = () => {
    throw new ConnectorError('PMS occupancy is read-only.', { retryable: false });
  };

  const table = (request: ConnectorRequest) => store.table(request);

  const findReservation = (request: ConnectorRequest) => {
    const records = table(request);
    const byId = records.get(request.key);
    if (byId) return byId;
    for (const record of records.values()) if (record.unit === request.key) return record;
    return undefined;
  };

  return {
    id: 'pms',
    label: 'PMS',
    objects: ['reservation', 'occupancy'],

    async get(request) {
      if (request.object === 'occupancy') return { found: true, record: occupancy(request) };
      const record = findReservation(request);
      return record
        ? { found: true, record: structuredClone(record) }
        : { found: false, record: null };
    },

    async create(request) {
      if (request.object === 'occupancy') readOnly();
      return store.once(request, () => {
        const records = table(request);
        const reservationId = store.newId(request, 'AA-', 5);
        const record = {
          ...writableFields(request.fields, RESERVATION_OWNED),
          reservationId,
          status: 'confirmed',
        };
        records.set(reservationId, record);
        return { found: true, record: structuredClone(record) };
      });
    },

    async update(request) {
      if (request.object === 'occupancy') readOnly();
      if ('reservationId' in request.fields && request.fields.reservationId !== request.key) {
        throw new ConnectorError("A reservation's ID can't be changed.", { retryable: false });
      }
      return store.once(request, () => {
        const records = table(request);
        const current = records.get(request.key);
        if (!current) return { found: false, record: null };
        const record = { ...current, ...writableFields(request.fields, RESERVATION_OWNED) };
        records.set(request.key, record);
        return { found: true, record: structuredClone(record) };
      });
    },

    async delete(request) {
      if (request.object === 'occupancy') readOnly();
      return store.once(request, () => {
        const records = table(request);
        const found = records.delete(request.key);
        return { found, record: null };
      });
    },
  };
}
