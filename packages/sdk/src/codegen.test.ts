import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { type CodegenInput, generateSdkCode, variableName } from './codegen';
import type { FlowDefinition } from './definition';
import * as sdk from './index';

function run(code: string): FlowDefinition {
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as { default?: sdk.Flow } };
  runInNewContext(js, { require: () => sdk, module, exports: module.exports });
  if (!module.exports.default) throw new Error('no default export');
  return module.exports.default.toDefinition();
}

const settings = { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '' };
const node = (id: string, type: string, name: string, cfg: Record<string, unknown>) => ({
  id,
  type,
  name,
  x: 0,
  y: 0,
  cfg,
});
const edge = (from: string, to: string, port = 'out') => ({
  id: `${from}-${to}-${port}`,
  from,
  to,
  port,
});

const strip = (def: { nodes: { x: number; y: number }[] }) =>
  def.nodes.map(({ x: _x, y: _y, ...rest }) => rest);

describe('variableName', () => {
  it('camel-cases step names as the prototype does', () => {
    expect(variableName('Look up reservation')).toBe('lookUpReservation');
    expect(variableName("Send on guest's channel")).toBe('sendOnGuestSChannel');
    expect(variableName('3 day reminder')).toBe('step3DayReminder');
    expect(variableName('—')).toBe('step');
  });
});

describe('generateSdkCode', () => {
  it('keeps text it cannot write as an expression exactly, and round-trips awkward values', () => {
    const def: CodegenInput = {
      trigger: { kind: 'event', name: 'demo.thing.happened' },
      settings: { ...settings, idempotency: '{{event.id}}' },
      nodes: [
        node('n1', 'trigger', 'Event: demo.thing.happened', {
          kind: 'event',
          name: 'demo.thing.happened',
        }),
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source holds a template literal on purpose.
        node('n2', 'code', 'Shape', { source: 'export default () => `a ${"b"} \\ c`;\r\n' }),
        node('n3', 'mcp', 'Availability', {
          contract: 'pms.get_availability',
          args: {
            unit: '{{ event.data["unit-id"] }}',
            odd: '{{event.data.x}}',
            index: '{{ steps["Shape"].list[2] }}',
            quoted: '{{ event.data["0"] }}',
            // biome-ignore lint/suspicious/noThenProperty: a key the generator must keep as text.
            then: '{{ event.data.then }}',
          },
          inputSchema: { type: 'object', required: ['unit'] },
        }),
        node('n4', 'message', 'Tell', {
          channel: 'sms',
          to: '{{ run.correlationId }}',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal text the generator must escape.
          template: 'Literal `ticks` and ${dollars} and {{ steps["Availability"].free }}',
        }),
      ],
      edges: [edge('n1', 'n2'), edge('n2', 'n3'), edge('n3', 'n4')],
    };
    const code = generateSdkCode(def, { name: 'Awkward' });
    expect(code).toContain('idempotencyKey: "{{event.id}}"');
    expect(code).toContain('unit: event.data["unit-id"]');
    expect(code).toContain('odd: "{{event.data.x}}"');
    expect(code).toContain('index: shape.list[2]');
    expect(code).toContain('quoted: "{{ event.data[\\"0\\"] }}"');
    expect(code).toContain('}, ({ event, run, step }) => {');
    const built = run(code);
    expect(strip(built)).toEqual(strip(def as unknown as FlowDefinition));
    expect(built.settings).toEqual(def.settings);
  });

  it('writes drafts with problems as comments, unconnected steps and loops', () => {
    const def: CodegenInput = {
      trigger: { kind: 'event', name: 'a.b' },
      settings,
      nodes: [
        node('n1', 'trigger', 'Event: a.b', { kind: 'event', name: 'a.b' }),
        node('n2', 'delay', 'Wait a bit', { duration: '' }),
        node('n3', 'condition', 'Check', { stepNodeId: 'n9', field: 'x', op: 'eq', value: 'y' }),
        node('n4', 'emit', 'Floating', { event: 'c.d' }),
      ],
      edges: [edge('n1', 'n2'), edge('n2', 'n3'), edge('n3', 'n2', 'true')],
    };
    const code = generateSdkCode(def, {
      name: 'Broken',
      versionLabel: 'draft',
      problems: [
        { nodeId: 'n2', message: 'Set how long to wait.' },
        { message: 'This flow loops back\nto an earlier step.' },
      ],
    });
    expect(code).toContain(
      '// Broken · draft\n// Problem: This flow loops back to an earlier step.',
    );
    expect(code).toContain('  // Problem: Set how long to wait.\n  step.sleep("Wait a bit", "",');
    expect(code).toContain('step: "n9"');
    expect(code).toContain('// loops back to "Wait a bit"');
    expect(code).toContain('// - "Floating" (emit, n4)');
    // Valid TypeScript all the same.
    expect(ts.transpileModule(code, { reportDiagnostics: true }).diagnostics).toEqual([]);
  });

  it('names agents in comments and uses steps["Name"] when a name is not unique', () => {
    const agentId = 'ag_01kbqz3t5ee8j9w0r5w1y2z3a4';
    const def: CodegenInput = {
      trigger: { kind: 'event', name: 'a.b' },
      settings,
      nodes: [
        node('n1', 'trigger', 'Event: a.b', { kind: 'event', name: 'a.b' }),
        node('n2', 'agent', 'Decide', { agentId, instruction: 'Go.', decisions: ['ok'] }),
        node('n3', 'agent', 'Decide', { agentId, instruction: 'Again.', decisions: ['ok'] }),
        node('n4', 'emit', 'Send', { event: 'c.d', data: { d: '{{ steps["Decide"].decision }}' } }),
      ],
      edges: [edge('n1', 'n2'), edge('n2', 'n3'), edge('n3', 'n4')],
    };
    const code = generateSdkCode(def, { name: 'Two', agentNames: { [agentId]: 'Ops\nagent' } });
    expect(code).toContain(`agentId: "${agentId}", // Ops agent`);
    // Neither result is read through its variable, so neither is declared.
    expect(code).not.toContain('const decide');
    expect(code).toContain('d: steps["Decide"].decision');
    expect(code).toContain('}, ({ steps, step }) => {');
    expect(strip(run(code))).toEqual(strip(def as unknown as FlowDefinition));
  });

  it('writes options in a fixed order whatever order jsonb returns the keys in', () => {
    // Postgres jsonb stores object keys shortest first; this is how a stored definition reads.
    const def: CodegenInput = {
      trigger: { kind: 'event', name: 'a.b' },
      settings,
      nodes: [
        node('n1', 'trigger', 'Event: a.b', { kind: 'event', name: 'a.b' }),
        node('n2', 'record', 'Create ticket', {
          op: 'create',
          key: '',
          fields: { unit: '{{ event.data.unit }}', id: 'x' },
          object: 'ticket',
          connector: 'pms',
        }),
        node('n3', 'record', 'Look up', {
          op: 'get',
          key: '{{ event.data.id }}',
          object: 'reservation',
          connector: 'pms',
        }),
        node('n4', 'condition', 'Found?', {
          op: 'eq',
          field: 'status',
          value: 'ok',
          stepNodeId: 'n3',
        }),
        node('n5', 'approval', 'Sign off', { sla: '15m', role: 'approver', title: 'Check' }),
        node('n6', 'message', 'Tell', { to: 'Rota', channel: 'sms', template: 'Done' }),
        node('n7', 'emit', 'Done', { data: { b: 'x', a: 'y' }, event: 'c.d' }),
      ],
      edges: [
        edge('n1', 'n2'),
        edge('n2', 'n3'),
        edge('n3', 'n4'),
        edge('n4', 'n5', 'true'),
        edge('n5', 'n6', 'approved'),
        edge('n6', 'n7'),
      ],
    };
    const code = generateSdkCode(def, { name: 'Order' });
    expect(code).toContain(
      [
        '  step.record("Create ticket", {',
        '    id: "n2",',
        '    connector: "pms",',
        '    op: "create",',
        '    object: "ticket",',
        '    fields: { id: "x", unit: event.data.unit },',
        '  });',
        '  const lookUp = step.record("Look up", {',
        '    id: "n3",',
        '    connector: "pms",',
        '    op: "get",',
        '    object: "reservation",',
        '    key: event.data.id,',
        '  });',
      ].join('\n'),
    );
    expect(code).toContain('{ id: "n4", step: lookUp, field: "status", op: "eq", value: "ok" }');
    expect(code).toContain('{ id: "n5", title: "Check", role: "approver", sla: "15m" }');
    expect(code).toContain('{ id: "n6", channel: "sms", to: "Rota", template: "Done" }');
    expect(code).toContain('{ id: "n7", event: "c.d", data: { a: "y", b: "x" } }');
    expect(code).not.toContain('key: ""');
    expect(code).not.toContain('const createTicket');
    expect(strip(run(code))).toEqual(strip(def as unknown as FlowDefinition));
  });
});
