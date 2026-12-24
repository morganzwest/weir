import { describe, expect, it } from 'vitest';
import {
  CONTRACT_COPY,
  CONTRACT_LIMITS,
  CONTRACT_TIME_PATTERN,
  type ContractField,
  contractFieldsSchema,
  contractJsonSchema,
  contractToolName,
  createContractSchema,
  publishContractVersionSchema,
} from './contract';

const issues = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((i) => i.message) ?? [];

describe('contract fields (FR-30, D-20)', () => {
  it('applies defaults and keeps options and format only where they mean something', () => {
    const fields = contractFieldsSchema.parse([
      { name: 'reservationId', type: 'string', required: true, description: ' Reservation ' },
      { name: 'category', type: 'enum', options: ['heating', 'wifi'] },
      { name: 'requestedTime', type: 'string', format: 'time' },
      { name: 'amount', type: 'number' },
    ]);
    expect(fields).toEqual([
      { name: 'reservationId', type: 'string', required: true, description: 'Reservation' },
      {
        name: 'category',
        type: 'enum',
        required: false,
        description: '',
        options: ['heating', 'wifi'],
      },
      {
        name: 'requestedTime',
        type: 'string',
        required: false,
        description: '',
        format: 'time',
      },
      { name: 'amount', type: 'number', required: false, description: '' },
    ]);
  });

  it('refuses empty lists, duplicate names and bad names', () => {
    expect(issues(contractFieldsSchema.safeParse([]))).toEqual([CONTRACT_COPY.fieldsEmpty]);
    expect(
      issues(
        contractFieldsSchema.safeParse([
          { name: 'a', type: 'string' },
          { name: 'a', type: 'number' },
        ]),
      ),
    ).toEqual([CONTRACT_COPY.fieldNamesUnique]);
    expect(issues(contractFieldsSchema.safeParse([{ name: '1st', type: 'string' }]))).toEqual([
      CONTRACT_COPY.fieldNameInvalid,
    ]);
    expect(issues(contractFieldsSchema.safeParse([{ name: '__proto__', type: 'string' }]))).toEqual(
      [CONTRACT_COPY.fieldNameReserved],
    );
  });

  it('needs unique options on enums only, and formats on strings only', () => {
    expect(issues(contractFieldsSchema.safeParse([{ name: 'c', type: 'enum' }]))).toEqual([
      CONTRACT_COPY.enumOptions,
    ]);
    expect(
      issues(contractFieldsSchema.safeParse([{ name: 'c', type: 'enum', options: ['a', 'a'] }])),
    ).toEqual([CONTRACT_COPY.enumOptionsUnique]);
    expect(
      issues(contractFieldsSchema.safeParse([{ name: 'c', type: 'string', options: ['a'] }])),
    ).toEqual([CONTRACT_COPY.optionsNotEnum]);
    expect(
      issues(contractFieldsSchema.safeParse([{ name: 'n', type: 'number', format: 'date' }])),
    ).toEqual([CONTRACT_COPY.formatNotString]);
  });
});

describe('contractJsonSchema() (FR-22 #2, FR-33, agents-pages §5)', () => {
  const fields: ContractField[] = [
    { name: 'reservationId', type: 'string', required: true, description: 'Reservation reference' },
    { name: 'requestedTime', type: 'string', required: true, description: '', format: 'time' },
    { name: 'arrival', type: 'string', required: false, description: '', format: 'date' },
    { name: 'email', type: 'string', required: false, description: '', format: 'email' },
    { name: 'at', type: 'string', required: false, description: '', format: 'date-time' },
    { name: 'amount', type: 'number', required: true, description: 'Requested amount' },
    { name: 'urgent', type: 'boolean', required: false, description: '' },
    {
      name: 'currency',
      type: 'enum',
      required: true,
      description: 'Currency',
      options: ['GBP', 'EUR', 'DKK'],
    },
    { name: 'reason', type: 'string', required: false, description: 'Why' },
  ];

  it('generates a draft 2020-12 object schema with additionalProperties false', () => {
    expect(contractJsonSchema('billing.refund.request', fields)).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'billing.refund.request',
      type: 'object',
      properties: {
        reservationId: { type: 'string', description: 'Reservation reference', minLength: 1 },
        requestedTime: { type: 'string', pattern: CONTRACT_TIME_PATTERN, minLength: 1 },
        arrival: { type: 'string', format: 'date' },
        email: { type: 'string', format: 'email' },
        at: { type: 'string', format: 'date-time' },
        amount: { type: 'number', description: 'Requested amount' },
        urgent: { type: 'boolean' },
        currency: { type: 'string', description: 'Currency', enum: ['GBP', 'EUR', 'DKK'] },
        reason: { type: 'string', description: 'Why' },
      },
      required: ['reservationId', 'requestedTime', 'amount', 'currency'],
      additionalProperties: false,
    });
  });

  it('is deterministic and keeps field order', () => {
    const a = JSON.stringify(contractJsonSchema('x.y', fields));
    const b = JSON.stringify(
      contractJsonSchema(
        'x.y',
        fields.map((f) => ({ ...f })),
      ),
    );
    expect(a).toBe(b);
    expect(Object.keys(contractJsonSchema('x.y', fields).properties)).toEqual(
      fields.map((f) => f.name),
    );
  });

  it('the time pattern accepts 24-hour HH:MM only', () => {
    const re = new RegExp(CONTRACT_TIME_PATTERN);
    expect(['00:00', '09:30', '23:59'].every((t) => re.test(t))).toBe(true);
    expect(['24:00', '9:30', '12:60', '12:30:00'].some((t) => re.test(t))).toBe(false);
  });

  it('names tools with underscores (FR-33)', () => {
    expect(contractToolName('guest.checkin.early_request')).toBe('guest_checkin_early_request');
  });
});

describe('list and object fields (D-221)', () => {
  const nested = [
    {
      name: 'statuses',
      type: 'list',
      required: true,
      description: 'Statuses to include',
      items: { type: 'enum', options: ['open', 'closed'] },
    },
    { name: 'tags', type: 'list' },
    {
      name: 'guest',
      type: 'object',
      fields: [
        { name: 'name', type: 'string', required: true },
        { name: 'email', type: 'string', format: 'email' },
      ],
    },
    {
      name: 'rooms',
      type: 'list',
      items: { type: 'object', fields: [{ name: 'beds', type: 'number', required: true }] },
    },
    { name: 'extra', type: 'object', fields: [] },
  ] as const;

  it('keeps items on lists and fields on objects, and drops empty ones', () => {
    const fields = contractFieldsSchema.parse(nested);
    expect(fields[0]).toEqual({
      name: 'statuses',
      type: 'list',
      required: true,
      description: 'Statuses to include',
      items: { type: 'enum', options: ['open', 'closed'] },
    });
    expect(fields[1]).toEqual({ name: 'tags', type: 'list', required: false, description: '' });
    expect(fields[2]?.fields?.[1]).toEqual({
      name: 'email',
      type: 'string',
      required: false,
      description: '',
      format: 'email',
    });
    expect(fields[4]).toEqual({ name: 'extra', type: 'object', required: false, description: '' });
  });

  it('generates nested schemas: arrays with items, strict objects, free lists and objects', () => {
    const schema = contractJsonSchema('crm.search', contractFieldsSchema.parse(nested));
    expect(schema.properties).toEqual({
      statuses: {
        type: 'array',
        description: 'Statuses to include',
        items: { type: 'string', enum: ['open', 'closed'] },
      },
      tags: { type: 'array' },
      guest: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          email: { type: 'string', format: 'email' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      rooms: {
        type: 'array',
        items: {
          type: 'object',
          properties: { beds: { type: 'number' } },
          required: ['beds'],
          additionalProperties: false,
        },
      },
      extra: { type: 'object' },
    });
    expect(schema.required).toEqual(['statuses']);
  });

  it('keeps items, fields, options and formats to the types they belong to', () => {
    for (const [field, message] of [
      [{ name: 'a', type: 'string', items: { type: 'string' } }, CONTRACT_COPY.itemsNotList],
      [
        { name: 'a', type: 'list', fields: [{ name: 'b', type: 'string' }] },
        CONTRACT_COPY.fieldsNotObject,
      ],
      [{ name: 'a', type: 'list', items: { type: 'enum' } }, CONTRACT_COPY.enumOptions],
      [
        { name: 'a', type: 'list', items: { type: 'number', format: 'date' } },
        CONTRACT_COPY.formatNotString,
      ],
      [
        {
          name: 'a',
          type: 'object',
          fields: [
            { name: 'b', type: 'string' },
            { name: 'b', type: 'number' },
          ],
        },
        CONTRACT_COPY.fieldNamesUnique,
      ],
    ] as const) {
      expect(issues(contractFieldsSchema.safeParse([field]))).toContain(message);
    }
  });

  it('limits nesting depth and the total number of fields', () => {
    const level = (depth: number): Record<string, unknown> =>
      depth === 0
        ? { name: 'leaf', type: 'string' }
        : { name: `l${depth}`, type: 'object', fields: [level(depth - 1)] };
    expect(contractFieldsSchema.safeParse([level(CONTRACT_LIMITS.nestingMax)]).success).toBe(true);
    expect(
      issues(contractFieldsSchema.safeParse([level(CONTRACT_LIMITS.nestingMax + 1)])),
    ).toContain(CONTRACT_COPY.nestingDeep);
    const wide = Array.from({ length: 5 }, (_, i) => ({
      name: `o${i}`,
      type: 'object',
      fields: Array.from({ length: 45 }, (_, j) => ({ name: `f${j}`, type: 'string' })),
    }));
    expect(issues(contractFieldsSchema.safeParse(wide))).toContain(CONTRACT_COPY.totalFieldsMany);
  });
});

describe('contract inputs', () => {
  it('defaults risk to medium and approval policy to None', () => {
    const parsed = createContractSchema.parse({
      name: 'guest.checkout.late_request',
      title: 'Request late check-out',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    expect(parsed).toMatchObject({ risk: 'medium', approvalPolicy: 'None', description: '' });
  });

  it('refuses names that are not dotted lower case', () => {
    const result = createContractSchema.safeParse({
      name: 'Guest Checkout',
      title: 'Request late check-out',
      fields: [{ name: 'a', type: 'string' }],
    });
    expect(issues(result)).toEqual([CONTRACT_COPY.nameInvalid]);
  });

  it('needs a change note on a new version', () => {
    const result = publishContractVersionSchema.safeParse({
      expectedVersion: 1,
      title: 'Request late check-out',
      fields: [{ name: 'a', type: 'string' }],
      note: '',
    });
    expect(issues(result)).toEqual([CONTRACT_COPY.noteShort]);
  });
});
