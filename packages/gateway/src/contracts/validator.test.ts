import { type ContractField, contractJsonSchema } from '@weir/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTRACT_VALIDATOR_CACHE_SIZE,
  ContractSchemaIntegrityError,
  clearContractValidators,
  contractSchemaHash,
  contractValidator,
  contractValidatorCacheSize,
  validateContractData,
} from './validator';

const fields: ContractField[] = [
  { name: 'reservationId', type: 'string', required: true, description: 'Reservation' },
  { name: 'requestedTime', type: 'string', required: true, description: '', format: 'time' },
  { name: 'arrival', type: 'string', required: false, description: '', format: 'date' },
  { name: 'at', type: 'string', required: false, description: '', format: 'date-time' },
  { name: 'email', type: 'string', required: false, description: '', format: 'email' },
  { name: 'amount', type: 'number', required: false, description: '' },
  { name: 'urgent', type: 'boolean', required: false, description: '' },
  {
    name: 'currency',
    type: 'enum',
    required: false,
    description: '',
    options: ['GBP', 'EUR', 'DKK'],
  },
];
const schema = contractJsonSchema('guest.checkin.early_request', fields);
const hash = contractSchemaHash(schema);

const check = (data: unknown) => validateContractData(hash, schema, data);
const messages = (data: unknown) => {
  const result = check(data);
  return result.ok ? [] : result.issues.map((i) => i.message);
};

afterEach(() => clearContractValidators());

describe('validateContractData() (FR-22 #2, D-20, D-115)', () => {
  it('accepts a valid payload', () => {
    expect(
      check({
        reservationId: 'AA-24811',
        requestedTime: '11:00',
        arrival: '2026-12-24',
        at: '2026-12-24T11:00:00Z',
        email: 'guest@example.com',
        amount: 120.5,
        urgent: false,
        currency: 'GBP',
      }),
    ).toEqual({ ok: true });
  });

  it('reports every missing required field, and an empty string as missing', () => {
    expect(messages({})).toEqual(['reservationId is required', 'requestedTime is required']);
    expect(messages({ reservationId: '', requestedTime: '10:00' })).toEqual([
      'reservationId is required',
    ]);
  });

  it('maps type, enum, format and pattern errors to field messages', () => {
    expect(
      messages({
        reservationId: 7,
        requestedTime: '9am',
        arrival: '24/12/2026',
        at: 'tomorrow',
        email: 'nope',
        amount: '100',
        urgent: 'yes',
        currency: 'USD',
      }),
    ).toEqual([
      'reservationId must be a string',
      'requestedTime must be HH:MM',
      'arrival must be a date (YYYY-MM-DD)',
      'at must be a date and time',
      'email must be an email address',
      'amount must be a number',
      'urgent must be true or false',
      'currency must be one of GBP, EUR, DKK',
    ]);
  });

  it('refuses unknown fields and never echoes caller text that is not a field name', () => {
    expect(messages({ reservationId: 'A', requestedTime: '10:00', roomNumber: 4 })).toEqual([
      'roomNumber is not a field of this contract',
    ]);
    expect(messages({ reservationId: 'A', requestedTime: '10:00', 'Jane Doe': 1 })).toEqual([
      'A field is not part of this contract',
    ]);
  });

  it('never puts values into messages', () => {
    const result = check({ reservationId: 'secret-value', requestedTime: 'secret-time' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});

describe('list and object fields (D-221)', () => {
  const nested: ContractField[] = [
    { name: 'reservationId', type: 'string', required: true, description: '' },
    {
      name: 'statuses',
      type: 'list',
      required: true,
      description: '',
      items: { type: 'enum', options: ['open', 'closed'] },
    },
    {
      name: 'guest',
      type: 'object',
      required: false,
      description: '',
      fields: [{ name: 'name', type: 'string', required: true, description: '' }],
    },
    {
      name: 'rooms',
      type: 'list',
      required: false,
      description: '',
      items: {
        type: 'object',
        fields: [{ name: 'beds', type: 'number', required: false, description: '' }],
      },
    },
    { name: 'meta', type: 'object', required: false, description: '' },
  ];
  const nestedSchema = contractJsonSchema('crm.tickets.search', nested);
  const nestedHash = contractSchemaHash(nestedSchema);
  const nestedMessages = (data: unknown) => {
    const result = validateContractData(nestedHash, nestedSchema, data);
    return result.ok ? [] : result.issues.map((i) => i.message);
  };

  it('accepts lists, nested objects and objects of any keys', () => {
    expect(
      nestedMessages({
        reservationId: 'A',
        statuses: ['open'],
        guest: { name: 'Sam' },
        rooms: [{ beds: 2 }, {}],
        meta: { anything: [1, 'two'] },
      }),
    ).toEqual([]);
  });

  it('names nested fields and list items, never their values', () => {
    expect(
      nestedMessages({
        reservationId: 'A',
        statuses: 'open',
        guest: { nickname: 'Secret Name' },
        rooms: [{ beds: 'two' }],
        meta: [],
      }),
    ).toEqual([
      'statuses must be a list',
      'guest.name is required',
      'guest.nickname is not a field of this contract',
      'rooms[0].beds must be a number',
      'meta must be an object',
    ]);
    expect(nestedMessages({ reservationId: 'A', statuses: ['pending'] })).toEqual([
      'statuses[0] must be one of open, closed',
    ]);
    expect(
      nestedMessages({ reservationId: 'A', statuses: [], guest: { name: 'S', 'Jo Doe': 1 } }),
    ).toEqual(['guest has a field that is not part of this contract']);
  });
});

describe('the compile cache (D-115)', () => {
  it('compiles a schema once per hash', () => {
    const first = contractValidator(hash, schema);
    const second = contractValidator(hash, structuredClone(schema));
    expect(second).toBe(first);
    expect(contractValidatorCacheSize()).toBe(1);
  });

  it('refuses a schema that does not match its hash', () => {
    expect(() => contractValidator('0'.repeat(64), schema)).toThrow(ContractSchemaIntegrityError);
  });

  // Compiles 501 Ajv validators: about 2 s locally, up to 15 s on a shared CI runner.
  it('stays bounded, evicting the least recently used', { timeout: 60_000 }, () => {
    const first = contractJsonSchema('a.b0', fields);
    const firstHash = contractSchemaHash(first);
    const firstValidator = contractValidator(firstHash, first);
    for (let i = 1; i <= CONTRACT_VALIDATOR_CACHE_SIZE; i += 1) {
      const s = contractJsonSchema(`a.b${i}`, fields);
      contractValidator(contractSchemaHash(s), s);
    }
    expect(contractValidatorCacheSize()).toBe(CONTRACT_VALIDATOR_CACHE_SIZE);
    // The first one was evicted, so asking again compiles a new validator.
    expect(contractValidator(firstHash, first)).not.toBe(firstValidator);
  });

  it('refuses a schema Ajv cannot compile in strict mode', () => {
    const bad = { type: 'object', unknownKeyword: true };
    expect(() => contractValidator(contractSchemaHash(bad), bad)).toThrow();
  });
});
