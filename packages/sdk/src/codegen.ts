// TypeScript for a flow definition, written with @weirlabs/sdk (SPEC FR-63, T5.6, D-186): the
// builder's Code view. The output is the prototype's shape (build-pages §3.12): steps walk from
// the trigger, each branch of a condition or approval is written out in full, and a connection
// back to a step already on the path is a `// loops back to` comment. Step IDs are written so the
// code builds the same definition again: running it with @weirlabs/sdk gives back the definition,
// positions aside (seeded-flows.test.ts proves it for every seeded flow).
//
// Drafts with problems still generate: what is valid is written, and problems are comments.
// Pure and dependency free, so the console and the SDK share it.

import { formatRefPath, type PathSegment, RESERVED_REF_KEYS, type RefRoot } from './refs';

export interface CodegenNode {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly cfg: Readonly<Record<string, unknown>>;
}

export interface CodegenEdge {
  readonly from: string;
  readonly to: string;
  readonly port: string;
}

/** A definition or a builder draft (configs may be half filled). */
export interface CodegenInput {
  readonly trigger: {
    readonly kind: string;
    readonly name: string;
    readonly contractId?: string | undefined;
    readonly cron?: string | undefined;
    readonly filter?: string | undefined;
    /** Called-by-a-flow inputs (D-245). */
    readonly fields?: readonly unknown[] | undefined;
  };
  readonly settings: {
    readonly retries: number;
    readonly timeoutMinutes: number;
    readonly concurrency: number;
    readonly idempotency: string;
  };
  readonly nodes: readonly CodegenNode[];
  readonly edges: readonly CodegenEdge[];
}

export interface CodegenProblem {
  /** The step the problem is on; none for the whole flow. */
  readonly nodeId?: string | undefined;
  readonly message: string;
}

export interface CodegenOptions {
  /** The flow's ID (`flw_…`). */
  readonly flowId?: string;
  readonly name: string;
  readonly description?: string;
  /** For the header comment, for example `v3 + unpublished changes` or `draft`. */
  readonly versionLabel?: string;
  /** Agent names by ID, written as comments next to agent IDs. */
  readonly agentNames?: Readonly<Record<string, string>>;
  /** Flow names by ID, written as comments next to the flows Run flow and For each call. */
  readonly flowNames?: Readonly<Record<string, string>>;
  /** Validation problems, written as comments where they are. */
  readonly problems?: readonly CodegenProblem[];
}

/** Lines are kept to about this many columns; longer objects and lists break over lines. */
const WIDTH = 100;
const SIMPLE_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SCHEMA_KEYS = new Set(['outputSchema', 'inputSchema']);
const RESERVED_WORDS = new Set(
  (
    'break case catch class const continue debugger default delete do else enum export extends ' +
    'false finally for function if import in instanceof new null return super switch this throw ' +
    'true try typeof var void while with yield let static implements interface package private ' +
    'protected public await async of arguments eval undefined NaN Infinity ' +
    // Names the generated code itself uses.
    'event steps step run flow contract webhook cron called item'
  ).split(' '),
);

const STEP_METHODS: Readonly<Record<string, string>> = {
  record: 'record',
  http: 'http',
  message: 'message',
  code: 'run',
  agent: 'agent',
  knowledge: 'retrieve',
  delay: 'sleep',
  wait: 'waitForEvent',
  emit: 'emit',
  mcp: 'mcp',
  subflow: 'runFlow',
  foreach: 'forEach',
  condition: 'condition',
  approval: 'approval',
};

/** Step types whose result is kept in a variable (they have an output worth reading). */
const RESULT_TYPES = new Set([
  'record',
  'http',
  'code',
  'agent',
  'knowledge',
  'wait',
  'mcp',
  'subflow',
  'foreach',
]);

/**
 * Option order per step type: the SDK's option interfaces and the README. Stored definitions
 * come back from Postgres jsonb with keys reordered (shortest first), so the order is fixed here
 * rather than taken from the input. Keys not listed follow in input order.
 */
const OPTION_ORDER: Readonly<Record<string, readonly string[]>> = {
  record: ['connector', 'op', 'object', 'key', 'fields', 'sampleResponse', 'retries'],
  http: ['method', 'url', 'connectionId', 'headers', 'body', 'sampleResponse', 'retries'],
  message: ['channel', 'to', 'template', 'retries'],
  code: ['source', 'timeoutMs', 'connectionIds', 'retries'],
  agent: ['agentId', 'instruction', 'decisions', 'outputSchema', 'retries'],
  knowledge: ['sourceIds', 'query', 'topK'],
  wait: ['event', 'match', 'timeout'],
  emit: ['event', 'topic', 'data'],
  mcp: ['contract', 'args', 'inputSchema', 'outputSchema', 'retries'],
  subflow: ['flowId', 'input', 'mode', 'onFailure'],
  foreach: ['items', 'flowId', 'input', 'concurrency', 'maxItems', 'onItemFailure'],
  condition: ['field', 'op', 'value'],
  approval: ['title', 'role', 'approverGroupId', 'sla'],
};

/** Maps of user-named keys (record fields, emit data and the like), written in key order. */
const KEYED_MAPS: Readonly<Record<string, ReadonlySet<string>>> = {
  record: new Set(['fields']),
  http: new Set(['headers']),
  emit: new Set(['data']),
  mcp: new Set(['args']),
  subflow: new Set(['input']),
  foreach: new Set(['input']),
};

/** The step's options in the fixed order, without values the SDK fills in itself. */
function orderedOptions(node: CodegenNode, cfg: Readonly<Record<string, unknown>>) {
  const order = OPTION_ORDER[node.type] ?? [];
  const rank = (key: string) => {
    const i = order.indexOf(key);
    return i === -1 ? order.length : i;
  };
  const keyed = KEYED_MAPS[node.type];
  return Object.entries(cfg)
    .filter(([key, value]) => !(node.type === 'record' && key === 'key' && value === ''))
    .map(([key, value]): [string, unknown] =>
      keyed?.has(key) && value !== null && typeof value === 'object' && !Array.isArray(value)
        ? [
            key,
            Object.fromEntries(
              Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            ),
          ]
        : [key, value],
    )
    .map((pair, index) => ({ pair, index }))
    .sort((a, b) => rank(a.pair[0]) - rank(b.pair[0]) || a.index - b.index)
    .map((e) => e.pair);
}

const BRANCH_PORTS: Readonly<Record<string, readonly [string, string]>> = {
  condition: ['true', 'false'],
  approval: ['approved', 'rejected'],
};

/** camelCase of a step name, as the prototype writes it (non-alphanumerics become spaces). */
export function variableName(name: string): string {
  const words = String(name)
    .replace(/[^A-Za-z0-9 ]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const joined = words
    .map((w, i) =>
      i === 0 ? w.toLowerCase() : (w[0] as string).toUpperCase() + w.slice(1).toLowerCase(),
    )
    .join('');
  if (joined === '') return 'step';
  return /^[0-9]/.test(joined) ? `step${joined}` : joined;
}

// ---------------------------------------------------------------------------------------------
// Templates to expressions

type TemplatePart = { text: string } | { root: RefRoot; segments: PathSegment[] };

// `item` is only valid in a For each step's inputs; the platform's validation says so elsewhere.
const ROOTS = new Set<string>(['event', 'steps', 'run', 'item']);

/** Reads `root(.name | [index] | ["name"])*`, exactly; null when it is anything else. */
function parsePathText(src: string): { root: RefRoot; segments: PathSegment[] } | null {
  const rootMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src);
  if (!rootMatch || !ROOTS.has(rootMatch[0])) return null;
  const root = rootMatch[0] as RefRoot;
  const segments: PathSegment[] = [];
  let i = rootMatch[0].length;
  while (i < src.length) {
    const rest = src.slice(i);
    const dot = /^\.([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
    const index = /^\[(0|[1-9][0-9]{0,14})\]/.exec(rest);
    if (dot?.[1]) {
      segments.push(dot[1]);
      i += dot[0].length;
    } else if (index?.[1]) {
      segments.push(Number(index[1]));
      i += index[0].length;
    } else if (rest.startsWith('["')) {
      let end = 2;
      while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1;
      if (rest[end + 1] !== ']') return null;
      try {
        segments.push(JSON.parse(rest.slice(1, end + 1)) as string);
      } catch {
        return null;
      }
      i += end + 2;
    } else {
      return null;
    }
  }
  if (segments.some((s) => typeof s === 'string' && RESERVED_REF_KEYS.has(s))) return null;
  if (root === 'steps' && typeof segments[0] !== 'string') return null;
  // Only paths the SDK writes back character for character become expressions.
  return formatRefPath(root, segments) === src ? { root, segments } : null;
}

/** Splits a template into text and paths; null when any placeholder is not canonical. */
function splitTemplate(source: string): TemplatePart[] | null {
  const parts: TemplatePart[] = [];
  let i = 0;
  while (i < source.length) {
    const open = source.indexOf('{{', i);
    if (open === -1) {
      parts.push({ text: source.slice(i) });
      break;
    }
    if (open > i) parts.push({ text: source.slice(i, open) });
    const close = source.indexOf('}}', open + 2);
    if (close === -1) return null;
    const inner = source.slice(open + 2, close);
    if (!inner.startsWith(' ') || !inner.endsWith(' ') || inner.length < 3) return null;
    const path = parsePathText(inner.slice(1, -1));
    if (!path) return null;
    parts.push(path);
    i = close + 2;
  }
  return parts;
}

/** Text inside a template literal, so that its value is exactly `text`. */
const literalText = (text: string) =>
  text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\r/g, '\\r');

const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;
const comment = (text: string) => text.replace(LINE_BREAKS, ' ').trim();

interface Scope {
  /** Step name to the variable that holds its result, for steps declared on this path. */
  readonly vars: ReadonlyMap<string, string>;
}

class Generator {
  readonly lines: string[] = [];
  readonly used = new Set<'event' | 'steps' | 'run' | 'item'>();
  readonly helpers = new Set<string>(['flow']);
  readonly #nodes: Map<string, CodegenNode>;
  readonly #out: Map<string, Map<string, string>>;
  readonly #varNames = new Map<string, string>();
  readonly #takenNames = new Set<string>();
  readonly #nameCounts = new Map<string, number>();
  readonly #problems: Map<string, string[]>;
  readonly visited = new Set<string>();
  /** `const` declarations, dropped afterwards when no later step reads the variable. */
  readonly declarations: { line: number; variable: string; prefix: string }[] = [];
  readonly readVars = new Set<string>();

  constructor(
    readonly input: CodegenInput,
    readonly options: CodegenOptions,
  ) {
    this.#nodes = new Map(input.nodes.map((n) => [n.id, n]));
    this.#out = new Map();
    for (const edge of input.edges) {
      const ports = this.#out.get(edge.from) ?? new Map<string, string>();
      if (!ports.has(edge.port)) ports.set(edge.port, edge.to);
      this.#out.set(edge.from, ports);
    }
    for (const node of input.nodes) {
      this.#nameCounts.set(node.name, (this.#nameCounts.get(node.name) ?? 0) + 1);
    }
    this.#problems = new Map();
    for (const problem of options.problems ?? []) {
      const key = problem.nodeId ?? '';
      this.#problems.set(key, [...(this.#problems.get(key) ?? []), comment(problem.message)]);
    }
  }

  problemsOf(nodeId: string): readonly string[] {
    return this.#problems.get(nodeId) ?? [];
  }

  next(nodeId: string, port: string): string | undefined {
    return this.#out.get(nodeId)?.get(port);
  }

  node(id: string): CodegenNode | undefined {
    return this.#nodes.get(id);
  }

  varFor(node: CodegenNode): string {
    const known = this.#varNames.get(node.id);
    if (known) return known;
    const base = variableName(node.name);
    let name = RESERVED_WORDS.has(base) ? `${base}Step` : base;
    for (let n = 2; this.#takenNames.has(name); n += 1) name = `${base}${n}`;
    this.#takenNames.add(name);
    this.#varNames.set(node.id, name);
    return name;
  }

  /** The expression for a template, or a string literal when it cannot be one. */
  template(source: string, scope: Scope, roots: ReadonlySet<string> = ROOTS): string {
    const parts = splitTemplate(source);
    const paths = parts?.filter((p): p is Exclude<TemplatePart, { text: string }> => 'root' in p);
    if (!parts || !paths || paths.length === 0 || paths.some((p) => !roots.has(p.root))) {
      return JSON.stringify(source);
    }
    const expr = (p: { root: RefRoot; segments: PathSegment[] }) => this.pathExpr(p, scope);
    if (parts.length === 1 && paths.length === 1) return expr(paths[0] as (typeof paths)[0]);
    return `\`${parts.map((p) => ('root' in p ? `\${${expr(p)}}` : literalText(p.text))).join('')}\``;
  }

  pathExpr(path: { root: RefRoot; segments: PathSegment[] }, scope: Scope): string {
    let out: string;
    let rest = path.segments;
    if (path.root === 'steps') {
      const name = String(path.segments[0]);
      const variable = this.#nameCounts.get(name) === 1 ? scope.vars.get(name) : undefined;
      if (variable) {
        out = variable;
        this.readVars.add(variable);
      } else {
        this.used.add('steps');
        out = `steps[${JSON.stringify(name)}]`;
      }
      rest = path.segments.slice(1);
    } else {
      this.used.add(path.root);
      out = path.root;
    }
    for (const segment of rest) {
      if (typeof segment === 'number') out += `[${segment}]`;
      else if (SIMPLE_NAME.test(segment)) out += `.${segment}`;
      else out += `[${JSON.stringify(segment)}]`;
    }
    return out;
  }

  /** Any JSON value as a literal; strings become template expressions unless `raw`. */
  /** `column` is where the value starts on its line, to decide whether it fits inline. */
  value(value: unknown, indent: number, scope: Scope, raw = false, column = indent * 2): string {
    if (typeof value === 'string') return raw ? JSON.stringify(value) : this.template(value, scope);
    if (Array.isArray(value)) {
      const items = value.map((item) => this.value(item, indent + 1, scope, raw));
      const inline = `[${items.join(', ')}]`;
      if (column + inline.length < WIDTH && !inline.includes('\n')) return inline;
      const pad = '  '.repeat(indent + 1);
      return `[\n${items.map((item) => `${pad}${item},`).join('\n')}\n${'  '.repeat(indent)}]`;
    }
    if (value !== null && typeof value === 'object') {
      return this.object(
        Object.entries(value).map(([key, item]) => ({
          key,
          value: this.value(
            item,
            indent + 1,
            scope,
            raw || SCHEMA_KEYS.has(key),
            (indent + 1) * 2 + key.length + 2,
          ),
        })),
        indent,
        column,
      );
    }
    return JSON.stringify(value ?? null);
  }

  object(entries: readonly Entry[], indent: number, column = indent * 2): string {
    if (entries.length === 0) return '{}';
    const key = (k: string) => (SIMPLE_NAME.test(k) ? k : JSON.stringify(k));
    const inline = `{ ${entries.map((e) => `${key(e.key)}: ${e.value}`).join(', ')} }`;
    if (
      column + inline.length + 2 < WIDTH &&
      !inline.includes('\n') &&
      entries.every((e) => e.comment === undefined)
    ) {
      return inline;
    }
    const pad = '  '.repeat(indent + 1);
    const body = entries.map(
      (e) => `${pad}${key(e.key)}: ${e.value},${e.comment ? ` // ${e.comment}` : ''}`,
    );
    return `{\n${body.join('\n')}\n${'  '.repeat(indent)}}`;
  }
}

interface Entry {
  readonly key: string;
  readonly value: string;
  readonly comment?: string;
}

function emitChain(
  g: Generator,
  start: string | undefined,
  indent: number,
  path: readonly string[],
  scope: Scope,
): void {
  const pad = '  '.repeat(indent);
  let id = start;
  let onPath = path;
  let vars = new Map(scope.vars);
  while (id !== undefined) {
    const node = g.node(id);
    if (!node) {
      g.lines.push(`${pad}// Connects to step ${comment(id)}, which does not exist.`);
      return;
    }
    if (onPath.includes(id)) {
      g.lines.push(`${pad}// loops back to ${JSON.stringify(comment(node.name))}`);
      return;
    }
    g.visited.add(id);
    for (const problem of g.problemsOf(id)) g.lines.push(`${pad}// Problem: ${problem}`);
    const here: Scope = { vars };
    const method = STEP_METHODS[node.type];
    if (!method) {
      g.lines.push(
        `${pad}// ${comment(node.name)}: a ${comment(node.type)} step cannot be written.`,
      );
      return;
    }
    const name = JSON.stringify(node.name);
    const cfg = node.cfg ?? {};
    const entries: Entry[] = [{ key: 'id', value: JSON.stringify(node.id) }];
    const branches = BRANCH_PORTS[node.type];

    if (node.type === 'delay') {
      const { duration, ...rest } = cfg;
      const options = g.object(
        [...entries, ...Object.entries(rest).map(([k, v]) => entry(g, node, k, v, indent, here))],
        indent,
      );
      g.lines.push(
        `${pad}step.sleep(${name}, ${g.value(duration ?? '', indent, here, false, 99)}, ${options});`,
      );
    } else if (branches) {
      if (node.type === 'condition') {
        const { stepNodeId, ...rest } = cfg;
        entries.push({ key: 'step', value: sourceExpr(g, String(stepNodeId ?? ''), here) });
        for (const [k, v] of orderedOptions(node, rest)) {
          entries.push(entry(g, node, k, v, indent, here));
        }
      } else {
        for (const [k, v] of orderedOptions(node, cfg)) {
          entries.push(entry(g, node, k, v, indent, here));
        }
      }
      const open = `${pad}step.${method}(${name}, `;
      g.lines.push(`${open}${g.object(entries, indent, open.length)}, {`);
      const nextPath = [...onPath, id];
      for (const port of branches) {
        const target = g.next(id, port);
        if (target === undefined) {
          if (port === 'rejected') {
            g.lines.push(`${pad}  // No rejected branch: a rejection ends the run as rejected.`);
          }
          continue;
        }
        g.lines.push(`${pad}  ${port}: () => {`);
        emitChain(g, target, indent + 2, nextPath, { vars });
        g.lines.push(`${pad}  },`);
      }
      g.lines.push(`${pad}});`);
      return;
    } else {
      for (const [k, v] of orderedOptions(node, cfg)) {
        entries.push(entry(g, node, k, v, indent, here));
      }
      const variable = RESULT_TYPES.has(node.type) ? g.varFor(node) : undefined;
      const open = `${pad}${variable ? `const ${variable} = ` : ''}step.${method}(${name}, `;
      if (variable) g.declarations.push({ line: g.lines.length, variable, prefix: pad });
      g.lines.push(`${open}${g.object(entries, indent, open.length)});`);
      if (variable) {
        vars = new Map(vars);
        vars.set(node.name, variable);
      }
    }
    onPath = [...onPath, id];
    id = g.next(id, 'out');
  }
}

function entry(
  g: Generator,
  node: CodegenNode,
  key: string,
  value: unknown,
  indent: number,
  scope: Scope,
): Entry {
  if (node.type === 'code' && key === 'source' && typeof value === 'string') {
    return { key, value: `\`${literalText(value)}\`` };
  }
  const column = (indent + 1) * 2 + key.length + 2;
  const rendered = g.value(value, indent + 1, scope, SCHEMA_KEYS.has(key), column);
  if (node.type === 'agent' && key === 'agentId' && typeof value === 'string') {
    const agentName = g.options.agentNames?.[value];
    if (agentName) return { key, value: rendered, comment: comment(agentName) };
  }
  if ((node.type === 'subflow' || node.type === 'foreach') && key === 'flowId') {
    const flowName = typeof value === 'string' ? g.options.flowNames?.[value] : undefined;
    if (flowName) return { key, value: JSON.stringify(value), comment: comment(flowName) };
    return { key, value: JSON.stringify(value ?? '') };
  }
  return { key, value: rendered };
}

/** The condition's step: its variable when it is in scope, otherwise its step ID. */
function sourceExpr(g: Generator, stepNodeId: string, scope: Scope): string {
  const source = g.node(stepNodeId);
  if (source) {
    const variable = scope.vars.get(source.name);
    if (variable && g.varFor(source) === variable) {
      g.readVars.add(variable);
      return variable;
    }
  }
  return JSON.stringify(stepNodeId);
}

function triggerExpr(g: Generator, input: CodegenInput, triggerNode: CodegenNode | undefined) {
  const t = input.trigger;
  const options: Entry[] = [];
  if (t.kind === 'contract')
    options.push({ key: 'contractId', value: JSON.stringify(t.contractId ?? '') });
  if (t.kind === 'schedule') options.push({ key: 'name', value: JSON.stringify(t.name) });
  if (t.filter !== undefined) options.push({ key: 'filter', value: JSON.stringify(t.filter) });
  if (t.kind === 'flow' && Array.isArray(t.fields) && t.fields.length > 0) {
    options.push({ key: 'fields', value: g.value(t.fields, 2, { vars: new Map() }, true, 12) });
  }
  if (triggerNode) {
    const label = t.kind === 'schedule' ? (t.cron ?? t.name) : t.name;
    const kindLabel: Record<string, string> = {
      contract: 'Contract',
      event: 'Event',
      webhook: 'Webhook',
      schedule: 'Schedule',
      flow: 'Called by a flow',
    };
    const defaultName = `${kindLabel[t.kind] ?? t.kind}: ${label}`.slice(0, 80);
    if (triggerNode.name !== defaultName) {
      options.push({ key: 'stepName', value: JSON.stringify(triggerNode.name) });
    }
    if (triggerNode.id !== 'n1')
      options.push({ key: 'stepId', value: JSON.stringify(triggerNode.id) });
  }
  const helper =
    t.kind === 'schedule'
      ? 'cron'
      : t.kind === 'contract'
        ? 'contract'
        : t.kind === 'flow'
          ? 'called'
          : t.kind;
  g.helpers.add(helper);
  const first = JSON.stringify(t.kind === 'schedule' ? (t.cron ?? '') : t.name);
  return options.length === 0
    ? `${helper}(${first})`
    : `${helper}(${first}, ${g.object(options, 1, 11 + helper.length + first.length)})`;
}

/** The flow as TypeScript using @weirlabs/sdk (the builder's Code view). */
export function generateSdkCode(input: CodegenInput, options: CodegenOptions): string {
  const g = new Generator(input, options);
  const triggerNode = input.nodes.find((n) => n.type === 'trigger');

  const head: string[] = [];
  const label = options.versionLabel ? ` · ${comment(options.versionLabel)}` : '';
  head.push(`// ${comment(options.name)}${label}`);
  if (options.description?.trim()) head.push(`// ${comment(options.description)}`);
  for (const problem of g.problemsOf('')) head.push(`// Problem: ${problem}`);
  if (triggerNode) {
    for (const problem of g.problemsOf(triggerNode.id)) head.push(`// Problem: ${problem}`);
  }

  const settings: Entry[] = [];
  if (options.flowId) settings.push({ key: 'id', value: JSON.stringify(options.flowId) });
  settings.push({ key: 'name', value: JSON.stringify(options.name) });
  settings.push({ key: 'trigger', value: triggerExpr(g, input, triggerNode) });
  settings.push({ key: 'retries', value: JSON.stringify(input.settings.retries) });
  settings.push({ key: 'timeout', value: JSON.stringify(`${input.settings.timeoutMinutes}m`) });
  settings.push({ key: 'concurrency', value: JSON.stringify(input.settings.concurrency) });
  if (input.settings.idempotency !== '') {
    const key = g.template(input.settings.idempotency, { vars: new Map() }, new Set(['event']));
    // The key reads the trigger event only, so the arrow's own `event` parameter is enough.
    g.used.delete('event');
    settings.push({
      key: 'idempotencyKey',
      value: key.startsWith('"') ? key : `(event) => ${key}`,
    });
  }

  if (triggerNode) g.visited.add(triggerNode.id);
  const first = triggerNode ? g.next(triggerNode.id, 'out') : undefined;
  emitChain(g, first, 1, triggerNode ? [triggerNode.id] : [], { vars: new Map() });
  const unconnected = input.nodes.filter((n) => !g.visited.has(n.id));
  if (unconnected.length > 0) {
    g.lines.push('  // Not connected to the trigger, so not part of the flow yet:');
    for (const node of unconnected) {
      g.lines.push(
        `  // - ${JSON.stringify(comment(node.name))} (${comment(node.type)}, ${comment(node.id)})`,
      );
      for (const problem of g.problemsOf(node.id)) g.lines.push(`  //   Problem: ${problem}`);
    }
  }

  for (const d of g.declarations) {
    if (g.readVars.has(d.variable)) continue;
    const line = g.lines[d.line] as string;
    g.lines[d.line] = d.prefix + line.slice(d.prefix.length + `const ${d.variable} = `.length);
  }

  const context = ['event', 'steps', 'run', 'item'].filter((k) => g.used.has(k as 'event'));
  const params = `{ ${[...context, 'step'].join(', ')} }`;
  const helpers = ['flow', 'contract', 'event', 'webhook', 'cron', 'called'].filter((h) =>
    g.helpers.has(h),
  );
  const settingsLines = settings.map((s) => `  ${s.key}: ${s.value},`);

  return [
    `import { ${helpers.join(', ')} } from "@weirlabs/sdk";`,
    '',
    ...head,
    'export default flow({',
    ...settingsLines,
    `}, (${params}) => {`,
    ...g.lines,
    '});',
    '',
  ].join('\n');
}
