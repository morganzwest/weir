import { contractFieldsSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import type { McpError } from './errors';
import {
  connectorContractName,
  contractFieldsFromInputSchema,
  isRepeatSafe,
  normaliseToolResult,
  riskFromAnnotations,
  TOOL_SCHEMA_COPY,
  toolSegment,
} from './tools';

describe('riskFromAnnotations', () => {
  it('maps read-only to low, destructive to high and anything else to medium', () => {
    expect(riskFromAnnotations({ readOnlyHint: true })).toBe('low');
    expect(riskFromAnnotations({ readOnlyHint: true, destructiveHint: true })).toBe('low');
    expect(riskFromAnnotations({ destructiveHint: true })).toBe('high');
    expect(riskFromAnnotations({ readOnlyHint: false, destructiveHint: false })).toBe('medium');
    expect(riskFromAnnotations(undefined)).toBe('medium');
  });

  it('treats read-only and idempotent tools as safe to repeat', () => {
    expect(isRepeatSafe({ readOnlyHint: true })).toBe(true);
    expect(isRepeatSafe({ idempotentHint: true })).toBe(true);
    expect(isRepeatSafe({ destructiveHint: true })).toBe(false);
    expect(isRepeatSafe(undefined)).toBe(false);
  });
});

describe('contract names', () => {
  it('turns tool names into event name segments', () => {
    expect(toolSegment('get_availability')).toBe('get_availability');
    expect(toolSegment('getAvailability')).toBe('get_availability');
    expect(toolSegment('create-hold.v2')).toBe('create_hold_v2');
    expect(toolSegment('---')).toBe('tool');
    expect(connectorContractName('pms', 'getAvailability')).toBe('pms.get_availability');
  });
});

describe('contractFieldsFromInputSchema', () => {
  it('maps strings, formats, enums, numbers, integers and booleans', () => {
    const result = contractFieldsFromInputSchema({
      type: 'object',
      properties: {
        from: { type: 'string', format: 'date', description: ' First night ' },
        at: { type: 'string', format: 'time' },
        building: { type: 'string', enum: ['A', 'B'] },
        guests: { type: 'integer' },
        rate: { type: ['number', 'null'] },
        pets: { type: 'boolean' },
        note: { type: 'string', format: 'uri' },
      },
      required: ['from', 'guests'],
    });
    expect(result).toEqual({
      ok: true,
      fields: [
        {
          name: 'from',
          type: 'string',
          format: 'date',
          required: true,
          description: 'First night',
        },
        { name: 'at', type: 'string', format: 'time', required: false, description: '' },
        { name: 'building', type: 'enum', options: ['A', 'B'], required: false, description: '' },
        { name: 'guests', type: 'number', required: true, description: '' },
        { name: 'rate', type: 'number', required: false, description: '' },
        { name: 'pets', type: 'boolean', required: false, description: '' },
        { name: 'note', type: 'string', required: false, description: '' },
      ],
    });
  });

  it('refuses schemas contracts cannot describe', () => {
    expect(contractFieldsFromInputSchema({ type: 'object', properties: {} })).toEqual({
      ok: false,
      problem: TOOL_SCHEMA_COPY.noArguments,
    });
    expect(contractFieldsFromInputSchema({ type: 'array' })).toEqual({
      ok: false,
      problem: TOOL_SCHEMA_COPY.notObject,
    });
    expect(
      contractFieldsFromInputSchema({
        type: 'object',
        properties: { rooms: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
      }),
    ).toEqual({ ok: false, problem: TOOL_SCHEMA_COPY.unsupported('rooms') });
    expect(
      contractFieldsFromInputSchema({
        type: 'object',
        properties: { 'bad-name': { type: 'string' } },
      }),
    ).toEqual({ ok: false, problem: TOOL_SCHEMA_COPY.badName('bad-name') });
  });
});

describe('lists and objects (D-221)', () => {
  it('maps arrays to lists and objects to their own fields', () => {
    expect(
      contractFieldsFromInputSchema({
        type: 'object',
        required: ['statuses'],
        properties: {
          statuses: {
            type: 'array',
            description: 'Ticket statuses to include',
            items: { type: 'string', enum: ['open', 'closed'] },
          },
          ids: { type: 'array', items: { type: 'integer' } },
          anything: { type: 'array' },
          guest: {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string' }, vip: { type: 'boolean' } },
          },
          meta: { type: 'object', additionalProperties: { type: 'string' } },
        },
      }),
    ).toEqual({
      ok: true,
      fields: [
        {
          name: 'statuses',
          required: true,
          description: 'Ticket statuses to include',
          type: 'list',
          items: { type: 'enum', options: ['open', 'closed'] },
        },
        { name: 'ids', required: false, description: '', type: 'list', items: { type: 'number' } },
        { name: 'anything', required: false, description: '', type: 'list' },
        {
          name: 'guest',
          required: false,
          description: '',
          type: 'object',
          fields: [
            { name: 'name', required: true, description: '', type: 'string' },
            { name: 'vip', required: false, description: '', type: 'boolean' },
          ],
        },
        { name: 'meta', required: false, description: '', type: 'object' },
      ],
    });
  });

  it('follows local $refs and optional values, and loosens what it cannot describe', () => {
    const result = contractFieldsFromInputSchema({
      type: 'object',
      $defs: {
        Room: {
          type: 'object',
          properties: {
            beds: { type: 'integer' },
            view: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
      },
      properties: {
        rooms: { type: 'array', items: { $ref: '#/$defs/Room' } },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional note' },
        grid: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
        mixed: {
          type: 'object',
          properties: { x: { oneOf: [{ type: 'string' }, { type: 'number' }] } },
        },
        missing: { $ref: '#/$defs/Nope' },
      },
    });
    expect(result).toEqual({ ok: false, problem: TOOL_SCHEMA_COPY.unsupported('missing') });
    const fine = contractFieldsFromInputSchema({
      type: 'object',
      $defs: {
        Room: {
          type: 'object',
          properties: {
            beds: { type: 'integer' },
            view: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
      },
      properties: {
        rooms: { type: 'array', items: { $ref: '#/$defs/Room' } },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional note' },
        grid: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
        mixed: {
          type: 'object',
          properties: { x: { oneOf: [{ type: 'string' }, { type: 'number' }] } },
        },
      },
    });
    expect(fine).toEqual({
      ok: true,
      fields: [
        {
          name: 'rooms',
          required: false,
          description: '',
          type: 'list',
          items: {
            type: 'object',
            fields: [
              { name: 'beds', required: false, description: '', type: 'number' },
              { name: 'view', required: false, description: '', type: 'string' },
            ],
          },
        },
        { name: 'note', required: false, description: 'Optional note', type: 'string' },
        // Lists of lists, and objects with a property of several kinds, take any values.
        { name: 'grid', required: false, description: '', type: 'list' },
        { name: 'mixed', required: false, description: '', type: 'object' },
      ],
    });
  });

  it('gives fields the contract schema accepts, however deep the tool schema goes', () => {
    let deep: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 8; i += 1) deep = { type: 'object', properties: { [`l${i}`]: deep } };
    const result = contractFieldsFromInputSchema({ type: 'object', properties: { deep } });
    if (!result.ok) throw new Error(result.problem);
    expect(contractFieldsSchema.safeParse(result.fields).success).toBe(true);
  });
});

describe('normaliseToolResult', () => {
  it('prefers structured content', () => {
    expect(
      normaliseToolResult('t', {
        content: [{ type: 'text', text: 'ignored' }],
        structuredContent: { count: 2 },
        isError: false,
      }),
    ).toEqual({ count: 2 });
  });

  it('parses JSON text, else keeps the text', () => {
    expect(
      normaliseToolResult('t', { content: [{ type: 'text', text: '{"a":1}' }], isError: false }),
    ).toEqual({ a: 1 });
    expect(
      normaliseToolResult('t', { content: [{ type: 'text', text: 'Two rooms' }], isError: false }),
    ).toEqual({ text: 'Two rooms' });
  });

  it('turns tool errors and oversized results into fixed-copy errors', () => {
    let failed: McpError | undefined;
    try {
      normaliseToolResult('get_availability', {
        content: [{ type: 'text', text: 'Guest Amelia Hart not found' }],
        isError: true,
      });
    } catch (error) {
      failed = error as McpError;
    }
    if (!failed) throw new Error('Expected a tool error.');
    expect(failed.code).toBe('tool_error');
    expect(failed.message).toBe('The get_availability tool reported an error.');
    expect(failed.message).not.toContain('Amelia');
    expect(() =>
      normaliseToolResult('t', {
        content: [],
        structuredContent: { big: 'x'.repeat(300 * 1024) },
        isError: false,
      }),
    ).toThrow(/more than 256 KB/);
  });
});
