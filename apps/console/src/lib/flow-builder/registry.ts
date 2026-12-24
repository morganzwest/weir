// Step type registry for the flow builder (T5.2, SPEC FR-61, FR-62, prototype build-pages §1, §3.2,
// §3.3, D-143). Everything the builder knows about a step type comes from ONE entry here: label,
// icon, category, palette entries, output ports, input port, default cfg, the summary line on the
// canvas and (from T5.3) the inspector form. A new step type, for example a connector action whose
// tools are only known at runtime, is added by registering an entry whose `paletteEntries()` reads
// the discovered tools from the context; nothing else in the builder changes.

import type { FlowDraft, FlowDraftNode } from '@weir/schemas';
import {
  APPROVAL_ROLES,
  jevPortsOf,
  jevQuestionText,
  NODE_PORTS,
  type NodeType,
  shortToolDescription,
} from '@weir/schemas';
import {
  BookOpen,
  Bot,
  Database,
  Globe,
  Headset,
  Hourglass,
  IterationCw,
  type LucideIcon,
  Plug,
  RadioTower,
  Scale,
  Send,
  Split,
  SquareTerminal,
  Timer,
  UserCheck,
  Workflow,
  Zap,
} from 'lucide-react';
import type { ComponentType } from 'react';
import type { InspectorCatalog } from './inspector-catalog';
import { RECORD_OP_LABELS, RECORD_SYSTEMS } from './inspector-forms';

/** CONVENTIONS §10.1 node categories; each has `--node-<category>` fill and `-fg` tokens. */
const NODE_CATEGORIES = ['trigger', 'action', 'code', 'agent', 'control', 'human', 'emit'] as const;
export type NodeCategory = (typeof NODE_CATEGORIES)[number];

/** Palette headings, in display order (build-pages §1). The trigger is not in the palette. */
export const CATEGORY_HEADINGS: Readonly<Record<NodeCategory, string>> = {
  trigger: 'Triggers',
  action: 'Low-code actions',
  code: 'Custom code',
  agent: 'AI',
  control: 'Control',
  human: 'People',
  emit: 'Events',
};

/** Tailwind classes for a category's icon tile (tokens from packages/ui tokens.css). */
export const CATEGORY_TILE: Readonly<Record<NodeCategory, string>> = {
  trigger: 'bg-node-trigger text-node-trigger-fg',
  action: 'bg-node-action text-node-action-fg',
  code: 'bg-node-code text-node-code-fg',
  agent: 'bg-node-agent text-node-agent-fg',
  control: 'bg-node-control text-node-control-fg',
  human: 'bg-node-human text-node-human-fg',
  emit: 'bg-node-emit text-node-emit-fg',
};

/** A step as the builder holds it: the draft node (any JSON cfg, FR-65). */
export type BuilderNode = FlowDraftNode;

/** What a step type may read when it builds defaults, summaries or palette entries. */
export interface BuilderContext {
  draft: FlowDraft;
  /** Agents of the workspace (ID and name), for defaults and summaries. */
  agents: readonly { id: string; name: string }[];
  /**
   * Data discovered at runtime, by step type (for example the tools a connector offers). Step
   * types that need it read their own key; the built-in ones ignore it.
   */
  discovered?: Readonly<Record<string, unknown>>;
  /** What the inspector forms pick from (T5.3); absent in tests and before it loads. */
  catalog?: InspectorCatalog;
}

/** Props the inspector form of a step type receives (T5.3 fills the forms). */
export interface InspectorProps {
  node: BuilderNode;
  context: BuilderContext;
  readOnly: boolean;
  /** Replaces the node's cfg and, when given, its name (one undo entry per 1.5 s burst). */
  onChange: (patch: { name?: string; cfg?: Record<string, unknown> }, coalesceKey?: string) => void;
}

/** One item of the step palette. A step type can offer several (for example one per tool). */
export interface PaletteEntry {
  /** Unique across the palette, for example `http` or `connector:crm.lookup`. */
  key: string;
  type: string;
  label: string;
  description: string;
  /** The tooltip when it says more than `description` (an MCP tool's full description, D-305). */
  title?: string;
  category: NodeCategory;
  icon: LucideIcon;
  /** Overrides the type's default cfg for steps added from this entry. */
  cfg?: Record<string, unknown>;
  /** Overrides the type label as the new step's name. */
  name?: string;
}

export interface NodeTypeDefinition {
  type: string;
  label: string;
  category: NodeCategory;
  icon: LucideIcon;
  /** Palette description and tooltip. */
  description: string;
  /** False for the trigger: it has no input port and cannot be added from the palette. */
  hasInput: boolean;
  /** Output ports in display order (left to right). A function so runtime types can vary them. */
  ports: (node: BuilderNode) => readonly string[];
  defaultCfg: (context: BuilderContext) => Record<string, unknown>;
  /** The body line of the node on the canvas (also its tooltip). */
  summary: (node: BuilderNode, context: BuilderContext) => string;
  /** Palette entries; defaults to one entry for the type. Return none to hide the type. */
  paletteEntries?: (context: BuilderContext) => readonly PaletteEntry[];
  /** The inspector form; until T5.3 the inspector shows its placeholder. */
  inspector?: ComponentType<InspectorProps>;
}

export class NodeTypeRegistry {
  readonly #types = new Map<string, NodeTypeDefinition>();

  register(definition: NodeTypeDefinition): this {
    if (this.#types.has(definition.type)) {
      throw new Error(`Step type ${definition.type} is already registered.`);
    }
    this.#types.set(definition.type, definition);
    return this;
  }

  /** Attaches the inspector form of a registered type (T5.3 keeps React forms out of this module). */
  setInspector(type: string, inspector: ComponentType<InspectorProps>): this {
    const definition = this.#types.get(type);
    if (!definition) throw new Error(`Step type ${type} is not registered.`);
    this.#types.set(type, { ...definition, inspector });
    return this;
  }

  get(type: string): NodeTypeDefinition | undefined {
    return this.#types.get(type);
  }

  /** The definition, or a neutral stand-in so a draft with an unknown type still renders. */
  resolve(type: string): NodeTypeDefinition {
    return this.#types.get(type) ?? unknownType(type);
  }

  list(): NodeTypeDefinition[] {
    return [...this.#types.values()];
  }

  portsOf(node: BuilderNode): readonly string[] {
    return this.resolve(node.type).ports(node);
  }

  /** Palette entries in category order, then registration order. */
  palette(context: BuilderContext): PaletteEntry[] {
    const entries = this.list()
      .filter((def) => def.hasInput)
      .flatMap((def) => (def.paletteEntries ? [...def.paletteEntries(context)] : [entryOf(def)]));
    const order = (category: NodeCategory) => NODE_CATEGORIES.indexOf(category);
    return entries
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => order(a.entry.category) - order(b.entry.category) || a.index - b.index)
      .map(({ entry }) => entry);
  }
}

const entryOf = (def: NodeTypeDefinition): PaletteEntry => ({
  key: def.type,
  type: def.type,
  label: def.label,
  description: def.description,
  category: def.category,
  icon: def.icon,
});

function unknownType(type: string): NodeTypeDefinition {
  return {
    type,
    label: type,
    category: 'control',
    icon: Split,
    description: '',
    hasInput: true,
    ports: () => ['out'],
    defaultCfg: () => ({}),
    summary: () => '',
  };
}

/** Palette search (build-pages §3.2): matches the label or the description. */
export function filterPalette(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [...entries];
  // The tooltip text too, so an MCP tool is still found by its contract or connection (D-305).
  return entries.filter((entry) =>
    [entry.label, entry.description, entry.title ?? ''].some((text) =>
      text.toLowerCase().includes(q),
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Summaries (build-pages §3.3)

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** `{op} {object} · {system}` in words: `Get reservation · PMS`, `Create work order · Work orders`. */
function recordSummary(cfg: Record<string, unknown>): string {
  const op = str(cfg.op);
  const system = str(cfg.connector);
  const object = str(cfg.object).replace(/_/g, ' ');
  const systemLabel = RECORD_SYSTEMS.find((s) => s.value === system)?.label ?? system;
  return `${RECORD_OP_LABELS[op] ?? op} ${object} · ${systemLabel}`;
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
  approver: 'Approver',
  admin: 'Admin',
  owner: 'Owner',
};

/** `15m`, `PT15M`, `P1D` or `1h30m` as `15 min`, `1 day`, `1 h 30 min`; anything else as is. */
export function humanDuration(value: string): string {
  const v = value.trim();
  const iso = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(v);
  const short = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(v);
  const match = v.startsWith('P') || v.startsWith('p') ? iso : short;
  if (!match || v === '' || /^p$/i.test(v) || /^pt$/i.test(v)) return v;
  const [, d, h, m, s] = match;
  const parts: string[] = [];
  if (d) parts.push(`${Number(d)} ${Number(d) === 1 ? 'day' : 'days'}`);
  if (h) parts.push(`${Number(h)} h`);
  if (m) parts.push(`${Number(m)} min`);
  if (s) parts.push(`${Number(s)} s`);
  return parts.length > 0 ? parts.join(' ') : v;
}

const withoutScheme = (url: string) => url.replace(/^https?:\/\//i, '');

function codeSummary(source: string): string {
  const line = source
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '' && !l.includes('export default'));
  return line ?? 'TypeScript';
}

const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  conversation: 'Same as conversation',
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Email',
  webchat: 'Web chat',
};

// ---------------------------------------------------------------------------------------------
// Built-in step types (SPEC FR-61, build-pages §1 and §3.2 defaults)

const builtinPorts = (type: NodeType) => () => NODE_PORTS[type];

/** The questions of a Jev step's cfg (anything else ignored). */
export function jevStepQuestions(
  cfg: Record<string, unknown>,
): { name: string; instructions?: string }[] {
  const questions = Array.isArray(cfg.questions) ? cfg.questions : [];
  return questions.flatMap((q) => {
    if (!q || typeof q !== 'object') return [];
    const r = q as Record<string, unknown>;
    return [
      {
        name: typeof r.name === 'string' ? r.name : '',
        ...(typeof r.instructions === 'string' ? { instructions: r.instructions } : {}),
      },
    ];
  });
}

/** `Asks Jev: Is this urgent?`, or `Asks Jev 3 questions` (D-309). */
export function jevStepSummary(cfg: Record<string, unknown>): string {
  const questions = jevStepQuestions(cfg);
  const [first] = questions;
  if (!first) return 'No questions yet';
  if (questions.length > 1) return `Asks Jev ${questions.length} questions`;
  return `Asks Jev: ${jevQuestionText(first.name, first)}`;
}

const TRIGGER_KIND_LABELS: Readonly<Record<string, string>> = {
  contract: 'Contract',
  event: 'Event',
  webhook: 'Webhook',
  schedule: 'Schedule',
  flow: 'Called by a flow',
};

/** The name of the flow a Run flow or For each step calls, from the catalog (D-244). */
function calledFlowName(node: BuilderNode, context: BuilderContext): string {
  const flowId = str(node.cfg.flowId);
  if (flowId === '') return 'No flow yet';
  return context.catalog?.flows.find((f) => f.id === flowId)?.name ?? 'Unknown flow';
}

export const BUILTIN_NODE_TYPES: readonly NodeTypeDefinition[] = [
  {
    type: 'trigger',
    label: 'Trigger',
    category: 'trigger',
    icon: Zap,
    description: 'What starts the flow',
    hasInput: false,
    ports: builtinPorts('trigger'),
    defaultCfg: () => ({ kind: 'event', name: '' }),
    summary: (node) => {
      const cron = str(node.cfg.cron);
      if (node.cfg.kind === 'schedule' && cron) return `cron ${cron}`;
      const name = str(node.cfg.name);
      return name || (TRIGGER_KIND_LABELS[str(node.cfg.kind)] ?? 'Trigger');
    },
  },
  {
    type: 'record',
    label: 'Record action',
    category: 'action',
    icon: Database,
    description: 'Get, create or update a record in a connected system',
    hasInput: true,
    ports: builtinPorts('record'),
    defaultCfg: () => ({
      connector: 'pms',
      op: 'get',
      object: 'reservation',
      key: '{{event.data.reservationId}}',
    }),
    summary: (node) => recordSummary(node.cfg),
  },
  {
    type: 'http',
    label: 'HTTP request',
    category: 'action',
    icon: Globe,
    description: 'Call any REST endpoint with a stored connection',
    hasInput: true,
    ports: builtinPorts('http'),
    defaultCfg: () => ({
      method: 'POST',
      url: 'https://api.example.com/v1/',
      body: '{\n  "id": "{{event.id}}"\n}',
    }),
    summary: (node) => `${str(node.cfg.method)} ${withoutScheme(str(node.cfg.url))}`.trim(),
  },
  {
    type: 'message',
    label: 'Send message',
    category: 'action',
    icon: Send,
    description: 'WhatsApp, SMS, email or web chat',
    hasInput: true,
    ports: builtinPorts('message'),
    defaultCfg: () => ({
      channel: 'conversation',
      to: '{{event.data.conversationId}}',
      template: 'Hi {{event.data.guestName}}, …',
    }),
    summary: (node) => {
      const channel = str(node.cfg.channel);
      return `${CHANNEL_LABELS[channel] ?? channel} → ${str(node.cfg.to)}`;
    },
  },
  {
    type: 'code',
    label: 'Code (TypeScript)',
    category: 'code',
    icon: SquareTerminal,
    description: 'Sandboxed TypeScript isolate',
    hasInput: true,
    ports: builtinPorts('code'),
    defaultCfg: () => ({
      source:
        'export default async ({ event, steps }) => {\n  // Runs in a sandboxed TypeScript isolate\n  return { ok: true };\n}',
    }),
    summary: (node) => codeSummary(str(node.cfg.source)),
  },
  {
    type: 'agent',
    label: 'Agent step',
    category: 'agent',
    icon: Bot,
    description: 'An agent reasons, retrieves and decides',
    hasInput: true,
    ports: builtinPorts('agent'),
    defaultCfg: (context) => ({
      agentId: context.agents[0]?.id ?? '',
      instruction: 'Describe what the agent should decide.',
      decisions: ['yes', 'no'],
    }),
    summary: (node, context) => {
      const agent = context.agents.find((a) => a.id === node.cfg.agentId)?.name ?? 'No agent';
      return `${agent} → ${list(node.cfg.decisions).join(' | ')}`;
    },
  },
  {
    type: 'knowledge',
    label: 'Knowledge lookup',
    category: 'agent',
    icon: BookOpen,
    description: 'Retrieve chunks from knowledge sources',
    hasInput: true,
    ports: builtinPorts('knowledge'),
    defaultCfg: () => ({ sourceIds: [], query: '{{event.data.message}}', topK: 3 }),
    summary: (node) => {
      const n = list(node.cfg.sourceIds).length;
      return `${n} ${n === 1 ? 'source' : 'sources'} · top ${num(node.cfg.topK) ?? 3}`;
    },
  },
  {
    type: 'condition',
    label: 'Condition',
    category: 'control',
    icon: Split,
    description: 'Branch on a previous step’s output',
    hasInput: true,
    ports: builtinPorts('condition'),
    // A new condition reads the most recent agent step (build-pages §3.2).
    defaultCfg: (context) => ({
      stepNodeId: context.draft.nodes.filter((n) => n.type === 'agent').at(-1)?.id ?? '',
      field: 'decision',
      op: 'eq',
      value: '',
    }),
    summary: (node, context) => {
      const source = context.draft.nodes.find((n) => n.id === node.cfg.stepNodeId)?.name ?? '?';
      const value = Array.isArray(node.cfg.value)
        ? list(node.cfg.value).join(', ')
        : str(node.cfg.value);
      const op = node.cfg.op === 'neq' ? '!=' : node.cfg.op === 'in' ? 'in' : '==';
      return `${source}.${str(node.cfg.field)} ${op} "${value}"`;
    },
  },
  {
    type: 'delay',
    label: 'Delay',
    category: 'control',
    icon: Timer,
    description: 'Durable sleep, survives restarts',
    hasInput: true,
    ports: builtinPorts('delay'),
    defaultCfg: () => ({ duration: '15m' }),
    summary: (node) => humanDuration(str(node.cfg.duration)),
  },
  {
    type: 'wait',
    label: 'Await event',
    category: 'control',
    icon: Hourglass,
    description: 'Pause until a correlated reply event arrives',
    hasInput: true,
    ports: builtinPorts('wait'),
    defaultCfg: () => ({ event: '', match: 'correlationId', timeout: '30m' }),
    summary: (node) =>
      `${str(node.cfg.event) || 'Any event'} · ${humanDuration(str(node.cfg.timeout))}`,
  },
  {
    type: 'approval',
    label: 'Human approval',
    category: 'human',
    icon: UserCheck,
    description: 'Pause for a decision in the approvals inbox',
    hasInput: true,
    ports: builtinPorts('approval'),
    defaultCfg: () => ({ title: 'Needs review', role: APPROVAL_ROLES[0], sla: '1h' }),
    summary: (node) => {
      const role = str(node.cfg.role);
      return `${ROLE_LABELS[role] ?? role} · SLA ${humanDuration(str(node.cfg.sla))}`;
    },
  },
  {
    type: 'emit',
    label: 'Emit event',
    category: 'emit',
    icon: RadioTower,
    description: 'Publish an event that can trigger other flows and agents',
    hasInput: true,
    ports: builtinPorts('emit'),
    defaultCfg: () => ({ event: '' }),
    summary: (node) => str(node.cfg.event) || 'No event yet',
  },
  {
    // T7.10: one palette entry per enabled MCP connector tool; none until a tool is enabled.
    type: 'mcp',
    label: 'MCP tool',
    category: 'action',
    icon: Plug,
    description: 'Call a tool of a connected MCP server',
    hasInput: true,
    ports: builtinPorts('mcp'),
    defaultCfg: () => ({ contract: '' }),
    summary: (node) => str(node.cfg.contract) || 'No tool yet',
    paletteEntries: (context) =>
      (context.catalog?.mcpTools ?? []).map((tool) => ({
        key: `mcp:${tool.contract}`,
        type: 'mcp',
        label: tool.title,
        // D-305: the model's short summary, else the description's first words; the full text is
        // the tooltip.
        description:
          tool.summary ??
          (shortToolDescription(tool.description) || `${tool.contract} on ${tool.connectionName}`),
        title: `${tool.contract} on ${tool.connectionName}${tool.description ? `. ${tool.description}` : ''}`,
        category: 'action' as const,
        icon: Plug,
        name: tool.title,
        cfg: {
          contract: tool.contract,
          args: {},
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        },
      })),
  },
  {
    // D-244: starts a published flow as a child run of this one, then waits for it or moves on.
    type: 'subflow',
    label: 'Run flow',
    category: 'control',
    icon: Workflow,
    description: 'Start another flow and wait for its result',
    hasInput: true,
    ports: builtinPorts('subflow'),
    defaultCfg: () => ({ flowId: '' }),
    summary: (node, context) => {
      const name = calledFlowName(node, context);
      return node.cfg.mode === 'detach' ? `${name} · carry on` : name;
    },
  },
  {
    // D-247: runs a flow once per item of a list, as child runs, and waits for all of them.
    type: 'foreach',
    label: 'For each',
    category: 'control',
    icon: IterationCw,
    description: 'Run another flow once for each item of a list',
    hasInput: true,
    ports: builtinPorts('foreach'),
    defaultCfg: () => ({ items: '', flowId: '' }),
    summary: (node, context) => {
      const at = num(node.cfg.concurrency) ?? 5;
      return `${calledFlowName(node, context)} · ${at} at once`;
    },
  },
  {
    // D-278: hands the run's conversation to a person (the workspace's hand-off points).
    type: 'handoff',
    label: 'Hand off',
    category: 'human',
    icon: Headset,
    description: 'Hand the conversation to a person and stop agents replying',
    hasInput: true,
    ports: builtinPorts('handoff'),
    defaultCfg: () => ({ reason: 'The guest needs a person.' }),
    summary: (node) => str(node.cfg.reason) || 'No reason yet',
  },
  {
    // D-309: asks Jev typed questions about the run's data; may route on one answer.
    type: 'jev',
    label: 'Jev decision',
    category: 'agent',
    icon: Scale,
    description: 'Ask Jev typed questions and route on the answer',
    hasInput: true,
    ports: (node) => jevPortsOf(node.cfg),
    defaultCfg: () => ({
      state: '{{ event.data }}',
      questions: [{ name: 'is_urgent', type: 'noul', instructions: 'Is this urgent?' }],
    }),
    summary: (node) => jevStepSummary(node.cfg),
  },
];

/** The builder's registry: the built-in step types. Further types register here. */
export const nodeTypes = new NodeTypeRegistry();
for (const definition of BUILTIN_NODE_TYPES) nodeTypes.register(definition);
