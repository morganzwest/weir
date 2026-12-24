// The mcp step in the builder (T7.10): one palette entry per enabled connector tool, an argument
// field per input schema property, and per-argument messages from the publish schema.

import { blankFlowDraft } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { EMPTY_CATALOG, type InspectorCatalog } from './inspector-catalog';
import {
  cfgFromForm,
  formFromCfg,
  mcpArguments,
  mcpStepArguments,
  stepFieldErrors,
} from './inspector-forms';
import { nodeTypes } from './registry';

const inputSchema = {
  type: 'object',
  properties: {
    from: { type: 'string', format: 'date', description: 'First night' },
    to: { type: 'string', format: 'date' },
    building: { type: 'string', enum: ['Shoreditch', 'Hoxton'] },
  },
  required: ['from', 'to'],
};

const catalog: InspectorCatalog = {
  ...EMPTY_CATALOG,
  mcpTools: [
    {
      connectionName: 'Property system',
      contract: 'pms.get_availability',
      title: 'Get availability',
      description: 'Free apartments.',
      risk: 'low',
      readOnly: true,
      inputSchema,
      outputSchema: { type: 'object', properties: { count: { type: 'integer' } } },
    },
  ],
};

describe('mcp step (T7.10)', () => {
  it('offers one palette entry per enabled tool, with its schemas in the cfg', () => {
    const context = {
      draft: blankFlowDraft({ kind: 'event', name: 'guest.message' }),
      agents: [],
      catalog,
    };
    const entries = nodeTypes.palette(context).filter((e) => e.type === 'mcp');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'mcp:pms.get_availability',
      label: 'Get availability',
      category: 'action',
      cfg: { contract: 'pms.get_availability', args: {}, inputSchema },
    });
    expect(
      nodeTypes
        .palette({ draft: blankFlowDraft({ kind: 'event', name: 'guest.message' }), agents: [] })
        .some((e) => e.type === 'mcp'),
    ).toBe(false);
  });

  it('edits one field per argument and keeps the schemas', () => {
    const cfg = {
      contract: 'pms.get_availability',
      args: { from: '{{event.data.from}}' },
      inputSchema,
    };
    expect(mcpArguments(cfg).map((a) => [a.name, a.required, a.options])).toEqual([
      ['from', true, []],
      ['to', true, []],
      ['building', false, ['Shoreditch', 'Hoxton']],
    ]);
    const form = formFromCfg('mcp', cfg);
    expect(form).toMatchObject({
      arg__from: '{{event.data.from}}',
      arg__to: '',
      arg__building: '',
    });
    const next = cfgFromForm('mcp', { ...form, arg__to: '{{event.data.to}}' }, cfg);
    expect(next).toEqual({
      contract: 'pms.get_availability',
      args: { from: '{{event.data.from}}', to: '{{event.data.to}}' },
      inputSchema,
    });
  });

  it('shows arguments an admin locked as locked, not as fields (D-225)', () => {
    const cfg = { contract: 'pms.get_availability', args: {}, inputSchema };
    const { editable, locked } = mcpStepArguments(cfg, ['building']);
    expect(editable.map((a) => a.name)).toEqual(['from', 'to']);
    expect(locked).toEqual(['building']);
    expect(mcpStepArguments(cfg).editable.map((a) => a.name)).toEqual(['from', 'to', 'building']);
  });

  it('puts a missing required argument on its own field', () => {
    const errors = stepFieldErrors('mcp', {
      contract: 'pms.get_availability',
      args: { from: '{{event.data.from}}' },
      inputSchema,
    });
    expect(Object.keys(errors)).toEqual(['arg__to']);
  });
});
