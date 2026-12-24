import { CONTRACT_COPY, type ContractDetail } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  appendRow,
  type ContractFormValues,
  dropRow,
  errorsFromIssues,
  type FieldRow,
  initialCreateValues,
  initialVersionValues,
  newFieldRow,
  parseOptions,
  patchRow,
  validateCreate,
  validateVersion,
} from './form';

let n = 0;
const key = () => `row${++n}`;

function values(patch: Partial<ContractFormValues> = {}): ContractFormValues {
  return {
    ...initialCreateValues(key),
    name: 'guest.checkout.late_request',
    title: 'Request late check-out',
    ...patch,
  };
}

const detail = {
  id: 'ctr_x',
  name: 'billing.refund.request',
  title: 'Request a refund',
  description: 'Money moves after approval.',
  risk: 'high',
  approvalPolicy: 'Always, by Finance',
  status: 'active',
  currentVersion: 3,
  current: {
    fields: [
      { name: 'reservationId', type: 'string', required: true, description: 'Reservation' },
      { name: 'currency', type: 'enum', required: true, description: '', options: ['GBP', 'EUR'] },
      { name: 'arrival', type: 'string', required: false, description: '', format: 'date' },
    ],
  },
} as unknown as ContractDetail;

describe('contract dialog form (agents-pages §4)', () => {
  it('starts a new contract with reservationId, Medium risk and approval None', () => {
    const start = initialCreateValues(key);
    expect(start).toMatchObject({ name: '', title: '', risk: 'medium', approvalPolicy: 'None' });
    expect(start.rows).toEqual([
      expect.objectContaining({
        name: 'reservationId',
        type: 'string',
        required: true,
        description: 'Reservation reference',
      }),
    ]);
  });

  it('builds the create input, ignoring blank rows and splitting enum options', () => {
    const result = validateCreate(
      values({
        rows: [
          ...initialCreateValues(key).rows,
          { ...newFieldRow(key()), name: 'kind', type: 'enum', options: ' a | b |  | c ' },
          { ...newFieldRow(key()), name: 'when', format: 'time' },
          newFieldRow(key()),
        ],
      }),
    );
    expect(result).toEqual({
      ok: true,
      input: {
        name: 'guest.checkout.late_request',
        title: 'Request late check-out',
        description: '',
        risk: 'medium',
        approvalPolicy: 'None',
        fields: [
          {
            name: 'reservationId',
            type: 'string',
            required: true,
            description: 'Reservation reference',
          },
          {
            name: 'kind',
            type: 'enum',
            required: false,
            description: '',
            options: ['a', 'b', 'c'],
          },
          { name: 'when', type: 'string', required: false, description: '', format: 'time' },
        ],
      },
    });
  });

  it('uses the prototype copy for its errors, keyed by field and row', () => {
    const rows = [
      { ...newFieldRow('r1'), name: 'a' },
      { ...newFieldRow('r2'), name: 'a' },
      { ...newFieldRow('r3'), name: 'colour', type: 'enum' as const },
    ];
    const result = validateCreate(values({ name: 'Bad Name', title: 'ab', rows }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toMatchObject({
      name: CONTRACT_COPY.nameInvalid,
      title: CONTRACT_COPY.titleShort,
      'fields.r2.name': CONTRACT_COPY.fieldNamesUnique,
      'fields.r3.options': CONTRACT_COPY.enumOptions,
    });
  });

  it('asks for at least one field', () => {
    const result = validateCreate(values({ rows: [newFieldRow('r1')] }));
    expect(result).toMatchObject({ ok: false, errors: { fields: CONTRACT_COPY.fieldsEmpty } });
  });

  it('flags a row with content but no name', () => {
    const result = validateCreate(
      values({ rows: [{ ...newFieldRow('r1'), description: 'Something' }] }),
    );
    expect(result).toMatchObject({
      ok: false,
      errors: { 'fields.r1.name': CONTRACT_COPY.fieldNameInvalid },
    });
  });

  it('starts a new version from the live one and needs a change note', () => {
    const start = initialVersionValues(detail, key);
    expect(start).toMatchObject({
      name: 'billing.refund.request',
      title: 'Request a refund',
      risk: 'high',
      approvalPolicy: 'Always, by Finance',
      note: '',
    });
    expect(start.rows.map((r) => [r.name, r.type, r.options, r.format])).toEqual([
      ['reservationId', 'string', '', 'none'],
      ['currency', 'enum', 'GBP | EUR', 'none'],
      ['arrival', 'string', '', 'date'],
    ]);
    expect(validateVersion(start, 3)).toMatchObject({
      ok: false,
      errors: { note: CONTRACT_COPY.noteShort },
    });
    const ok = validateVersion({ ...start, note: 'Added arrival', risk: 'medium' }, 3, {
      confirmRiskDowngrade: true,
    });
    expect(ok).toMatchObject({
      ok: true,
      input: {
        expectedVersion: 3,
        note: 'Added arrival',
        risk: 'medium',
        confirmRiskDowngrade: true,
      },
    });
  });

  it('maps server issue paths back to rows', () => {
    expect(
      errorsFromIssues(
        { 'fields.1.name': 'Taken', name: 'Exists', confirmRiskDowngrade: 'Confirm' },
        { 'fields.0': 'r1', 'fields.1': 'r3' },
      ),
    ).toEqual({ 'fields.r3.name': 'Taken', name: 'Exists', form: 'Confirm' });
  });

  it('splits enum options on bars', () => {
    expect(parseOptions(' GBP |EUR|| DKK ')).toEqual(['GBP', 'EUR', 'DKK']);
  });
});

describe('list and object fields (D-221)', () => {
  const nested = {
    ...detail,
    current: {
      fields: [
        {
          name: 'statuses',
          type: 'list',
          required: true,
          description: 'Statuses',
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
      ],
    },
  } as unknown as ContractDetail;

  it('round-trips nested fields through the builder rows', () => {
    const start = initialVersionValues(nested, key);
    expect(
      start.rows.map((r) => [r.name, r.type, r.itemType, r.options, r.children.length]),
    ).toEqual([
      ['statuses', 'list', 'enum', 'open | closed', 0],
      ['guest', 'object', 'any', '', 1],
      ['rooms', 'list', 'object', '', 1],
      ['meta', 'object', 'any', '', 0],
    ]);
    const result = validateVersion({ ...start, note: 'Same fields' }, 3);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.input.fields).toEqual(
      (nested.current.fields as unknown[]).map((f) => expect.objectContaining(f as object)),
    );
  });

  it('adds, edits and removes nested rows, and keys nested errors by row', () => {
    let rows: FieldRow[] = [{ ...newFieldRow('g'), name: 'guest', type: 'object' }];
    rows = appendRow(rows, 'g', newFieldRow('n1'));
    rows = appendRow(rows, 'g', newFieldRow('n2'));
    rows = patchRow(rows, 'n1', { name: 'name' });
    rows = patchRow(rows, 'n2', { name: 'name', type: 'enum' });
    const result = validateCreate(values({ rows }));
    expect(result).toMatchObject({
      ok: false,
      errors: {
        'fields.n2.name': CONTRACT_COPY.fieldNamesUnique,
        'fields.n2.options': CONTRACT_COPY.enumOptions,
      },
    });
    rows = dropRow(rows, 'n2');
    expect(rows[0]?.children.map((r) => r.key)).toEqual(['n1']);
    expect(validateCreate(values({ rows }))).toMatchObject({
      ok: true,
      input: {
        fields: [
          {
            name: 'guest',
            type: 'object',
            fields: [{ name: 'name', type: 'string', required: false, description: '' }],
          },
        ],
      },
    });
  });

  it('sends a list of anything without items, and maps item option errors to the row', () => {
    const rows = [
      { ...newFieldRow('a'), name: 'tags', type: 'list' as const },
      { ...newFieldRow('b'), name: 'states', type: 'list' as const, itemType: 'enum' as const },
    ];
    const result = validateCreate(values({ rows }));
    expect(result).toMatchObject({
      ok: false,
      errors: { 'fields.b.options': CONTRACT_COPY.enumOptions },
    });
    expect(
      errorsFromIssues(
        { 'fields.0.items.fields.1.name': 'Taken' },
        {
          'fields.0': 'a',
          'fields.0.items.fields.1': 'c',
        },
      ),
    ).toEqual({ 'fields.c.name': 'Taken' });
  });
});
