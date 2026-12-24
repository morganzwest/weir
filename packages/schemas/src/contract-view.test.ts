import { describe, expect, it } from 'vitest';
import { type ContractField, contractJsonSchema } from './contract';
import {
  CONTRACT_KEY_FIELD_MAX,
  contractCallKeyFields,
  contractCurlExample,
  contractExampleBody,
  contractMcpTool,
  contractSummaryLine,
} from './contract-view';

const FIELDS: ContractField[] = [
  { name: 'reservationId', type: 'string', required: true, description: 'Reservation' },
  { name: 'guestName', type: 'string', required: false, description: '' },
  { name: 'amount', type: 'number', required: true, description: '' },
  { name: 'currency', type: 'enum', required: true, description: '', options: ['GBP', 'EUR'] },
  { name: 'urgent', type: 'boolean', required: true, description: '' },
  { name: 'arrival', type: 'string', required: true, description: '', format: 'date' },
  { name: 'requestedTime', type: 'string', required: true, description: '', format: 'time' },
];

describe('contractSummaryLine (agents-pages §5 header)', () => {
  it('joins title and description with a full stop', () => {
    expect(contractSummaryLine('Request a refund', 'Raise a refund for Finance.')).toBe(
      'Request a refund. Raise a refund for Finance.',
    );
  });

  it('does not double the full stop and drops an empty description', () => {
    expect(contractSummaryLine('Request a refund.', 'Money moves later.')).toBe(
      'Request a refund. Money moves later.',
    );
    expect(contractSummaryLine('Request a refund', '  ')).toBe('Request a refund');
  });
});

describe('contractMcpTool (FR-33)', () => {
  it('names the tool with underscores and carries the JSON Schema unchanged', () => {
    const jsonSchema = contractJsonSchema('billing.refund.request', FIELDS);
    const tool = contractMcpTool({
      name: 'billing.refund.request',
      title: 'Request a refund',
      description: 'Money only moves after a person approves it.',
      jsonSchema,
      risk: 'high',
    });
    expect(tool).toEqual({
      name: 'billing_refund_request',
      title: 'Request a refund',
      description:
        'Request a refund. Money only moves after a person approves it. Publishes billing.refund.request and returns the event ID, the correlation ID and the runs it started.',
      inputSchema: jsonSchema,
      annotations: {
        title: 'Request a refund',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    });
  });

  it('marks low risk read-only and says a connector contract answers asynchronously (D-193)', () => {
    const tool = contractMcpTool({
      name: 'pms.get_availability',
      title: 'Get availability',
      description: '',
      jsonSchema: contractJsonSchema('pms.get_availability', FIELDS),
      risk: 'low',
      connection: 'Property system',
    });
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool.description).toBe(
      'Get availability. Asynchronous: publishes pms.get_availability and returns the event ID and the runs it started. The Property system tool is called by those runs, so its result is not returned here.',
    );
  });
});

describe('contractExampleBody', () => {
  it('fills required fields only, with values the schema accepts', () => {
    expect(contractExampleBody(FIELDS)).toEqual({
      reservationId: '…',
      amount: 100,
      currency: 'GBP',
      urgent: true,
      arrival: '2026-01-31',
      requestedTime: '12:30',
    });
  });

  it('fills every field when asked', () => {
    expect(contractExampleBody(FIELDS, { optional: true })).toHaveProperty('guestName', '…');
  });
});

describe('contractCurlExample (agents-pages §5 MCP and API)', () => {
  it('posts the required fields to /v1/contracts/{name} with a key and an idempotency key', () => {
    const curl = contractCurlExample('https://api.weir.morganwest.me/', 'guest.issue.report', [
      { name: 'reservationId', type: 'string', required: true, description: '' },
      { name: 'guests', type: 'number', required: true, description: '' },
      { name: 'note', type: 'string', required: false, description: '' },
    ]);
    expect(curl).toBe(
      [
        'curl https://api.weir.morganwest.me/v1/contracts/guest.issue.report \\',
        '  -H "Authorization: Bearer $WEIR_KEY" \\',
        '  -H "Idempotency-Key: reservationId-123" \\',
        '  -H "Content-Type: application/json" \\',
        `  -d '{"reservationId":"…","guests":100}'`,
      ].join('\n'),
    );
  });

  it('escapes single quotes so the body stays one shell word', () => {
    const curl = contractCurlExample('http://127.0.0.1:3001', 'a.b', [
      { name: 'kind', type: 'enum', required: true, description: '', options: ["it's"] },
    ]);
    expect(curl).toContain(`-d '{"kind":"it'\\''s"}'`);
  });
});

describe('contractCallKeyFields (Recent calls)', () => {
  it('shows the first two properties as k=v', () => {
    expect(contractCallKeyFields({ reservationId: 'AA-24811', amount: 160, currency: 'GBP' })).toBe(
      'reservationId=AA-24811 amount=160',
    );
  });

  it('follows the contract field order when given', () => {
    expect(
      contractCallKeyFields({ amount: 160, reason: 'x', reservationId: 'AA-1' }, [
        'reservationId',
        'amount',
      ]),
    ).toBe('reservationId=AA-1 amount=160');
    expect(contractCallKeyFields({ extra: 1, amount: 2 }, ['missing', 'amount'])).toBe(
      'amount=2 extra=1',
    );
  });

  it('shortens long values and stringifies objects', () => {
    const long = 'x'.repeat(CONTRACT_KEY_FIELD_MAX + 10);
    const shown = contractCallKeyFields({ a: long, b: { nested: true } });
    expect(shown).toBe(`a=${'x'.repeat(CONTRACT_KEY_FIELD_MAX - 1)}… b={"nested":true}`);
  });

  it('is empty for payloads that are not objects', () => {
    expect(contractCallKeyFields(null)).toBe('');
    expect(contractCallKeyFields([1, 2])).toBe('');
    expect(contractCallKeyFields('text')).toBe('');
  });
});
