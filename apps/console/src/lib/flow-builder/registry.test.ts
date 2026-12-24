import { blankFlowDraft, NODE_TYPES } from '@weir/schemas';
import { Plug } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_NODE_TYPES,
  filterPalette,
  humanDuration,
  NodeTypeRegistry,
  nodeTypes,
} from './registry';
import { builderCommandFor } from './shortcuts';

/** A stand-in inspector form. */
function Form() {
  return null;
}

const draft = blankFlowDraft({ kind: 'event', name: 'guest.message' });
const context = { draft, agents: [{ id: 'ag_1', name: 'Front desk' }] };

describe('step type registry', () => {
  it('attaches an inspector form to a registered type only (T5.3)', () => {
    const registry = new NodeTypeRegistry();
    for (const def of BUILTIN_NODE_TYPES) registry.register(def);
    registry.setInspector('delay', Form);
    expect(registry.get('delay')?.inspector).toBe(Form);
    expect(registry.get('emit')?.inspector).toBeUndefined();
    expect(() => registry.setInspector('nope', Form)).toThrow('Step type nope is not registered.');
  });

  it('covers every SPEC step type with its FR-61 ports', () => {
    expect(nodeTypes.list().map((d) => d.type)).toEqual([...NODE_TYPES]);
    const node = (type: string) => ({ id: 'x', type, name: '', x: 0, y: 0, cfg: {} }) as never;
    expect(nodeTypes.portsOf(node('condition'))).toEqual(['true', 'false']);
    expect(nodeTypes.portsOf(node('approval'))).toEqual(['approved', 'rejected']);
    expect(nodeTypes.portsOf(node('http'))).toEqual(['out']);
  });

  it('builds the palette in category order without the trigger, and searches it', () => {
    const palette = nodeTypes.palette(context);
    expect(palette.map((e) => e.type)).toEqual([
      'record',
      'http',
      'message',
      'code',
      'agent',
      'knowledge',
      'jev',
      'condition',
      'delay',
      'wait',
      'subflow',
      'foreach',
      'approval',
      'handoff',
      'emit',
    ]);
    expect(filterPalette(palette, 'endpoint').map((e) => e.type)).toEqual(['http']);
    expect(filterPalette(palette, 'zzz')).toEqual([]);
  });

  it('adds a Jev decision that asks Jev and routes on one answer (D-309)', () => {
    const jev = nodeTypes.get('jev');
    expect(jev).toMatchObject({
      label: 'Jev decision',
      category: 'agent',
      description: 'Ask Jev typed questions and route on the answer',
      hasInput: true,
    });
    const cfg = jev?.defaultCfg(context) ?? {};
    expect(cfg).toEqual({
      state: '{{ event.data }}',
      questions: [{ name: 'is_urgent', type: 'noul', instructions: 'Is this urgent?' }],
    });
    const node = (c: Record<string, unknown>) =>
      ({ id: 'n2', type: 'jev', name: 'Decide', x: 0, y: 0, cfg: c }) as never;
    expect(nodeTypes.portsOf(node(cfg))).toEqual(['out']);
    expect(nodeTypes.portsOf(node({ ...cfg, router: { question: 'is_urgent' } }))).toEqual([
      'yes',
      'no',
    ]);
    const choice = {
      state: '{{ event.data }}',
      questions: [{ name: 'kind', type: 'choice', criteria: { repair: 'r', clean: 'c' } }],
      router: { question: 'kind' },
    };
    expect(nodeTypes.portsOf(node(choice))).toEqual(['choice:repair', 'choice:clean', 'other']);
    expect(jev?.summary(node(cfg), context)).toBe('Asks Jev: Is this urgent?');
    expect(
      jev?.summary(node({ questions: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] }), context),
    ).toBe('Asks Jev 3 questions');
    expect(jev?.summary(node({ questions: [{ name: 'needs_repair' }] }), context)).toBe(
      'Asks Jev: Needs repair',
    );
    expect(jev?.summary(node({}), context)).toBe('No questions yet');
  });

  it('registers a runtime step type whose palette entries come from discovered data', () => {
    const registry = new NodeTypeRegistry();
    for (const def of BUILTIN_NODE_TYPES) registry.register(def);
    registry.register({
      type: 'connector',
      label: 'Connector action',
      category: 'action',
      icon: Plug,
      description: 'Call a tool of a connected server',
      hasInput: true,
      ports: () => ['out'],
      defaultCfg: () => ({}),
      summary: (node) => String(node.cfg.tool ?? ''),
      paletteEntries: (ctx) =>
        ((ctx.discovered?.connector as string[] | undefined) ?? []).map((tool) => ({
          key: `connector:${tool}`,
          type: 'connector',
          label: tool,
          description: 'Connector tool',
          category: 'action' as const,
          icon: Plug,
          cfg: { tool },
        })),
    });
    expect(() => registry.register(BUILTIN_NODE_TYPES[0] as never)).toThrow();
    const palette = registry.palette({ ...context, discovered: { connector: ['crm.lookup'] } });
    expect(palette.filter((e) => e.type === 'connector')).toMatchObject([
      { key: 'connector:crm.lookup', cfg: { tool: 'crm.lookup' } },
    ]);
    expect(registry.resolve('missing').label).toBe('missing');
  });

  it('lists MCP tools with their short summary, the full description as the tooltip (D-305)', () => {
    const tool = {
      connectionName: 'Property system',
      title: 'Get availability',
      risk: 'low' as const,
      readOnly: true,
      inputSchema: { type: 'object' },
      outputSchema: null,
    };
    const long =
      'Returns the free units of the property for the given range of dates, with rates and restrictions. Dates are ISO 8601.';
    const catalog = {
      base: '/o/w',
      flowId: 'flw_1',
      flowName: 'Flow',
      contracts: [],
      agents: [],
      knowledgeSources: [],
      connections: [],
      flows: [],
      mcpTools: [
        {
          ...tool,
          contract: 'pms.get_availability',
          description: long,
          summary: 'Lists free rooms for a date range',
        },
        { ...tool, contract: 'pms.list_units', title: 'List units', description: long },
        { ...tool, contract: 'pms.ping', title: 'Ping', description: '' },
      ],
    };
    const entries = nodeTypes.palette({ ...context, catalog }).filter((e) => e.type === 'mcp');
    expect(entries.map((e) => [e.description, e.title])).toEqual([
      ['Lists free rooms for a date range', `pms.get_availability on Property system. ${long}`],
      [
        'Returns the free units of the property for the given…',
        `pms.list_units on Property system. ${long}`,
      ],
      ['pms.ping on Property system', 'pms.ping on Property system'],
    ]);
    // Search finds a tool by its summary, and by its contract or full description.
    expect(filterPalette(entries, 'free rooms').map((e) => e.key)).toEqual([
      'mcp:pms.get_availability',
    ]);
    expect(filterPalette(entries, 'pms.list').map((e) => e.key)).toEqual(['mcp:pms.list_units']);
    expect(filterPalette(entries, 'iso 8601')).toHaveLength(2);
  });

  it('summarises steps as the prototype does', () => {
    const s = (type: string, cfg: Record<string, unknown>) =>
      nodeTypes
        .resolve(type)
        .summary({ id: 'n9', type, name: '', x: 0, y: 0, cfg } as never, context);
    expect(s('http', { method: 'POST', url: 'https://api.example.com/v1/' })).toBe(
      'POST api.example.com/v1/',
    );
    expect(s('agent', { agentId: 'ag_1', decisions: ['yes', 'no'] })).toBe('Front desk → yes | no');
    expect(s('approval', { role: 'approver', sla: 'PT15M' })).toBe('Approver · SLA 15 min');
    expect(s('condition', { stepNodeId: 'n1', field: 'decision', op: 'eq', value: 'yes' })).toBe(
      'Event: guest.message.decision == "yes"',
    );
    expect(s('code', { source: 'export default async () => {\n  return 1;\n}' })).toBe('return 1;');
    expect(s('knowledge', { sourceIds: ['a'], topK: 4 })).toBe('1 source · top 4');
    expect(s('record', { connector: 'pms', op: 'get', object: 'reservation' })).toBe(
      'Get reservation · PMS',
    );
    expect(s('record', { connector: 'work_orders', op: 'create', object: 'work_order' })).toBe(
      'Create work order · Work orders',
    );
    expect(s('record', { connector: 'erp', op: 'get', object: 'invoice' })).toBe(
      'Get invoice · erp',
    );
    expect(humanDuration('1h30m')).toBe('1 h 30 min');
    expect(humanDuration('P1D')).toBe('1 day');
  });
});

describe('builder shortcuts', () => {
  const key = (
    k: string,
    mods: Partial<{ ctrl: boolean; meta: boolean; shift: boolean }> = {},
  ) => ({
    key: k,
    ctrlKey: mods.ctrl ?? false,
    metaKey: mods.meta ?? false,
    shiftKey: mods.shift ?? false,
    altKey: false,
  });
  const idle = { typing: false, dialogOpen: false };

  it('maps the build-pages §3.3 shortcuts', () => {
    expect(builderCommandFor(key('s', { ctrl: true }), idle)).toBe('save');
    expect(builderCommandFor(key('z', { meta: true }), idle)).toBe('undo');
    expect(builderCommandFor(key('Z', { ctrl: true, shift: true }), idle)).toBe('redo');
    expect(builderCommandFor(key('y', { ctrl: true }), idle)).toBe('redo');
    expect(builderCommandFor(key('d', { ctrl: true }), idle)).toBe('duplicate');
    expect(builderCommandFor(key('Delete'), idle)).toBe('delete');
    expect(builderCommandFor(key('Backspace'), idle)).toBe('delete');
    expect(builderCommandFor(key('Escape'), idle)).toBe('escape');
    expect(builderCommandFor(key('a'), idle)).toBeNull();
  });

  it('maps the context menu shortcuts (D-157)', () => {
    expect(builderCommandFor(key('a', { ctrl: true }), idle)).toBe('selectAll');
    expect(builderCommandFor(key('F2'), idle)).toBe('rename');
    expect(builderCommandFor({ ...key('!', { shift: true }), code: 'Digit1' }, idle)).toBe('fit');
    expect(builderCommandFor({ ...key(')', { shift: true }), code: 'Digit0' }, idle)).toBe(
      'zoomReset',
    );
    expect(
      builderCommandFor(key('a', { ctrl: true }), { typing: true, dialogOpen: false }),
    ).toBeNull();
  });

  it('only save works while typing; nothing while a dialog is open', () => {
    const typing = { typing: true, dialogOpen: false };
    expect(builderCommandFor(key('s', { ctrl: true }), typing)).toBe('save');
    expect(builderCommandFor(key('z', { ctrl: true }), typing)).toBeNull();
    expect(builderCommandFor(key('Backspace'), typing)).toBeNull();
    expect(
      builderCommandFor(key('s', { ctrl: true }), { typing: false, dialogOpen: true }),
    ).toBeNull();
  });
});
