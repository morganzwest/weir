// Flow validation (SPEC FR-64, FR-34; D-12, D-13, D-18, D-98, D-125, D-145).
//
// `validateFlow(draft, context?)` returns every issue with a stable shape the builder renders
// (live issues, node error borders, the issues dialog) and the publish service enforces: errors
// block publish, warnings do not. It is pure: what it needs from the database (agents, contracts,
// webhooks, knowledge sources, the workspace policy) arrives in `context`, which the core flow
// service loads. Without a context only the rules decidable from the definition run.
//
// Errors decidable from the definition alone come from `flowDefinitionSchema` (D-98), so stored
// versions and the validator can never disagree; this module gives them codes and step IDs and
// adds the warnings and the context rules on top. Messages name steps, agents and contracts,
// never event data (golden rule 8).

import { CONTRACT_RISK_RANK, type ContractRisk } from './contract';
import {
  CALLABLE_TRIGGER_KINDS,
  FLOW_COPY,
  type FlowDefinition,
  type FlowDraft,
  type FlowStatus,
  flowDefinitionSchema,
  flowDraftSchema,
  type TriggerKind,
} from './flow';
import { CRON_FIELD_COUNT_MESSAGE } from './flow-cron';
import { CYCLE_MESSAGE, NODE_PORTS, reachableFrom } from './flow-graph';
import {
  type ContractFieldLike,
  templateReferenceProblems,
  type ValueSchemaContext,
} from './flow-values';
import type { ApprovalTier } from './policy';

export const FLOW_ISSUE_SEVERITIES = ['error', 'warning'] as const;
export type FlowIssueSeverity = (typeof FLOW_ISSUE_SEVERITIES)[number];

/** Stable issue codes. The builder may key behaviour on them; never rename one. */
export const FLOW_ISSUE_CODES = [
  // Definition errors (flowDefinitionSchema, D-98).
  'invalid_draft',
  'invalid_definition',
  'trigger_count',
  'trigger_missing',
  'trigger_contract',
  'trigger_cron',
  'trigger_config',
  'trigger_unconnected',
  'trigger_mismatch',
  'trigger_input',
  'self_connection',
  'missing_step',
  'invalid_port',
  'one_per_port',
  'duplicate_step_id',
  'duplicate_connection_id',
  'cycle',
  'step_name',
  'step_config',
  'agent_missing',
  'decisions_missing',
  'condition_source',
  'condition_upstream',
  'condition_value',
  'approved_branch',
  'emit_event',
  'emit_loop',
  'wait_event',
  'http_url',
  'call_flow_missing',
  'foreach_items',
  // Context errors.
  'agent_not_found',
  'agent_provider_disconnected',
  'agent_output_schema',
  // D-256: a Jev (rules-based) agent cannot decide a flow agent step in v1.
  'agent_rules_based',
  // D-309: a Jev decision step needs Jev set up with an API key (Settings > Model providers).
  'jev_not_set_up',
  'contract_not_found',
  'contract_mismatch',
  'approval_required',
  'call_flow_not_found',
  'call_self',
  'call_not_callable',
  'call_unpublished',
  'call_input_missing',
  'call_input_unknown',
  // D-237: WhatsApp, SMS and email need an active HubSpot connection with that channel.
  'hubspot_connection_missing',
  'hubspot_channel_unavailable',
  // D-237: HubSpot's API does not send WhatsApp messages today (a warning, so it still publishes).
  'hubspot_whatsapp_api',
  // Template references (D-153): decidable from the draft; field and type checks of the trigger
  // data and emit data use the contracts in the context when there is one.
  'template_step_missing',
  'template_step_not_upstream',
  'template_field_missing',
  'template_type_mismatch',
  // Warnings.
  'unreachable',
  'condition_branch_unconnected',
  'duplicate_step_name',
  'knowledge_no_sources',
  'knowledge_source_missing',
  'agent_paused',
  'contract_deprecated',
  'webhook_missing',
  'emit_no_data',
  'call_flow_paused',
] as const;
export type FlowIssueCode = (typeof FLOW_ISSUE_CODES)[number];

/** One validation issue (the builder's and the publish service's shared shape). */
export interface FlowIssue {
  readonly severity: FlowIssueSeverity;
  readonly code: FlowIssueCode;
  readonly message: string;
  /** The step the issue belongs to, for "Go to" and the node error border. */
  readonly nodeId?: string;
  /** The connection the issue belongs to. */
  readonly edgeId?: string;
  /** Dotted path into the definition, for example `nodes.3.cfg.value`. */
  readonly path?: string;
}

/** Copy for the rules this module adds (prototype build-pages §3.6 where it exists). */
export const FLOW_VALIDATION_COPY = {
  unreachable: (name: string) => `“${name}” is not connected to the trigger and will never run.`,
  branchUnconnected: (port: string) =>
    `The ${port} branch is not connected; the run will end there.`,
  duplicateName: (name: string) =>
    `Two steps are named “${name}”. Step names are durable checkpoint keys and must be unique.`,
  noSources: 'No knowledge sources selected.',
  sourceMissing: 'A selected knowledge source no longer exists. Choose another source.',
  agentNotFound: 'The agent for this step no longer exists. Choose another agent.',
  providerDisconnected: (agent: string, provider: string) =>
    `${agent} uses ${provider}, which is not connected.`,
  agentPaused: (agent: string) => `${agent} is paused.`,
  /** D-256, D-309: flows ask Jev with a Jev decision step instead. */
  agentRulesBased: (agent: string) =>
    `${agent} is a decision agent. Decision agents cannot be used in flow agent steps. Use a Jev decision step, or choose an agent with a model.`,
  /** D-309. */
  jevNotSetUp: 'Jev is not set up with an API key. Add one in Settings > Model providers.',
  contractNotFound: 'The contract that starts this flow no longer exists.',
  contractMismatch: (name: string) => `The trigger event must be the contract name, ${name}.`,
  contractDeprecated: (name: string) => `${name} is deprecated.`,
  /** DECISIONS build#9 (FR-34). */
  approvalRequired: (contract: string, risk: ContractRisk, step: string) =>
    `${contract} is ${risk} risk: add an approval before ${step}.`,
  /** D-13; a warning, not an error (D-145, D-199). */
  webhookMissing: (name: string) => `No active webhook sends ${name}. Create one in Developers.`,
  /** D-18. */
  emitNoData: (contract: string, fields: readonly string[]) =>
    `This step sends no data, but ${contract} requires ${fields.join(', ')}.`,
  outputSchemaNotObject: 'The output schema must describe an object with properties.',
  outputSchemaReserved: 'The output schema cannot redefine decision, reason or text.',
  outputSchemaInvalid: 'The output schema is not a valid JSON Schema.',
  /** D-245, D-248. */
  callFlowNotFound: 'The flow this step runs no longer exists. Choose another flow.',
  callSelf: 'A flow cannot run itself. Choose another flow.',
  callNotCallable: (name: string) =>
    `${name} cannot be run by a step. Give it a “Called by a flow” or contract trigger.`,
  callUnpublished: (name: string) => `${name} is not published yet. Publish it first.`,
  callPaused: (name: string) => `${name} is paused, so this step will fail until it is turned on.`,
  callInputUnknown: (input: string, name: string) => `${name} has no input called ${input}.`,
  /** D-237. */
  hubspotNone: (channel: string) =>
    `No active HubSpot connection can send ${channel}. Connect HubSpot in Settings > Integrations, with this channel in one of its inboxes.`,
  hubspotNotFound: 'The HubSpot connection for this step no longer exists. Choose another.',
  hubspotInactive: (name: string) =>
    `${name} is paused or needs attention, so it cannot send messages. Resume it in Settings > Integrations, or choose another connection.`,
  hubspotNoChannel: (name: string, channel: string) =>
    `${name} cannot send ${channel}: none of the inboxes it answers has this channel. Choose another connection, or add the channel in HubSpot.`,
  hubspotAccountMissing: (name: string) =>
    `The chosen account is no longer one of ${name}'s channels. Choose another account.`,
  hubspotWhatsapp:
    'HubSpot does not let apps send WhatsApp messages through its API yet, so this step fails until it does. Send an SMS or email instead, or reply from the HubSpot inbox.',
} as const;

/** What a message step's channel sends, in validation copy (D-237). */
const HUBSPOT_CHANNEL_NOUNS: Readonly<Record<string, string>> = {
  whatsapp: 'WhatsApp messages',
  sms: 'SMS messages',
  email: 'emails',
};

/**
 * FR-34: step types with an effect outside Weir's own records (record `get` counts). D-244: a Run
 * flow or For each step counts, because the flow it runs may act.
 */
export const SIDE_EFFECT_STEP_TYPES = [
  'record',
  'http',
  'message',
  'emit',
  'mcp',
  'subflow',
  'foreach',
] as const;

export interface FlowValidationAgent {
  readonly name: string;
  /** D-257: absent reads as `llm`. */
  readonly kind?: 'llm' | 'jev';
  readonly status: 'active' | 'paused';
  /** Display label of the agent's model provider, for example "Anthropic". */
  readonly providerLabel: string;
  readonly providerConnected: boolean;
}

export interface FlowValidationContract {
  readonly name: string;
  readonly risk: ContractRisk;
  readonly status: 'active' | 'deprecated';
  /** Required field names of the live version (D-18 warning). */
  readonly requiredFields: readonly string[];
  /**
   * Fields of the live version (D-153 template reference checks). Absent means unknown: the
   * trigger's event data and emit data are then not checked field by field.
   */
  readonly fields?: readonly ContractFieldLike[];
}

/** A flow a Run flow or For each step may call (D-245). */
export interface FlowValidationCalledFlow {
  readonly name: string;
  readonly status: FlowStatus;
  /** True when the flow has a live version. */
  readonly published: boolean;
  /** Its live trigger kind (the draft's while unpublished). */
  readonly triggerKind: TriggerKind;
  /** Its input fields: the flow trigger's, or the contract's live fields; absent when unknown. */
  readonly fields?: readonly ContractFieldLike[];
}

/** A HubSpot connection as message steps see it (D-237). */
export interface FlowValidationHubspot {
  readonly name: string;
  readonly status: 'active' | 'paused' | 'failed';
  /** Send channels with an active account in the inboxes it answers. */
  readonly channels: ReadonlySet<string>;
  /** Those accounts by ID, with their channel. */
  readonly accounts: ReadonlyMap<string, string>;
}

/** What the database-dependent rules need. Absent entries mean "not found or deleted" (D-12). */
export interface FlowValidationContext {
  /** Guardrails `approvalTier` (FR-34). */
  readonly approvalTier: ApprovalTier;
  /** Live (not deleted) agents by ID: at least those the draft references. */
  readonly agents: ReadonlyMap<string, FlowValidationAgent>;
  /** Contracts by ID: at least the trigger's. */
  readonly contractsById: ReadonlyMap<string, FlowValidationContract>;
  /** Contracts by name: at least those the draft's emit steps send. */
  readonly contractsByName: ReadonlyMap<string, FlowValidationContract>;
  /** Live knowledge source IDs: at least those the draft references. */
  readonly knowledgeSourceIds: ReadonlySet<string>;
  /** Event names of the workspace's active inbound webhooks (D-13). */
  readonly webhookEvents: ReadonlySet<string>;
  /**
   * D-237: the workspace's HubSpot connections by ID, oldest first. Absent: the WhatsApp, SMS and
   * email rules do not run (no database).
   */
  readonly hubspotConnections?: ReadonlyMap<string, FlowValidationHubspot>;
  /**
   * Compiles a JSON Schema the way agent steps do (Ajv, strict), throwing when it is refused
   * (D-125). Without it only the shape of `outputSchema` is checked.
   */
  readonly compileJsonSchema?: (schema: Record<string, unknown>) => void;
  /** D-245: flows by ID (not deleted), at least those the draft's Run flow and For each call. */
  readonly flows?: ReadonlyMap<string, FlowValidationCalledFlow>;
  /** D-248: the flow being validated, which none of its steps may run. */
  readonly flowId?: string;
  /**
   * D-309: Jev is set up with an API key for the organisation. Absent: the Jev decision rule does
   * not run (no database).
   */
  readonly jevReady?: boolean;
  /**
   * D-314: connector contracts of enabled tools that only read (the server's `readOnlyHint`) and
   * need no approval. An `mcp` step calling one is a lookup, not a side effect (FR-34), so it may
   * run before the approval of a high-risk trigger. Absent: every `mcp` step is a side effect.
   */
  readonly readOnlyTools?: ReadonlySet<string>;
}

export interface FlowValidation {
  /** True when there is no error (warnings allowed): the flow can be published. */
  readonly ok: boolean;
  /** Errors first, then warnings: schema errors, then trigger rules, then step rules. */
  readonly issues: readonly FlowIssue[];
  readonly errors: readonly FlowIssue[];
  readonly warnings: readonly FlowIssue[];
  /** The parsed definition when the definition schema accepted it (not yet normalised). */
  readonly definition?: FlowDefinition;
}

// ---------------------------------------------------------------------------------------------
// Definition (zod) issues to coded issues

const MESSAGE_CODES = new Map<string, FlowIssueCode>([
  [FLOW_COPY.triggerCount, 'trigger_count'],
  [FLOW_COPY.triggerName, 'trigger_missing'],
  [FLOW_COPY.triggerContract, 'trigger_contract'],
  [FLOW_COPY.triggerContractOnly, 'trigger_config'],
  [FLOW_COPY.triggerCronOnly, 'trigger_cron'],
  [CRON_FIELD_COUNT_MESSAGE, 'trigger_cron'],
  [FLOW_COPY.triggerUnconnected, 'trigger_unconnected'],
  [FLOW_COPY.triggerMismatch, 'trigger_mismatch'],
  [FLOW_COPY.triggerInput, 'trigger_input'],
  [FLOW_COPY.selfConnection, 'self_connection'],
  [FLOW_COPY.missingStep, 'missing_step'],
  [FLOW_COPY.onePerPort, 'one_per_port'],
  [FLOW_COPY.duplicateNodeId, 'duplicate_step_id'],
  [FLOW_COPY.duplicateEdgeId, 'duplicate_connection_id'],
  [FLOW_COPY.stepName, 'step_name'],
  [FLOW_COPY.agentMissing, 'agent_missing'],
  [FLOW_COPY.decisionsMissing, 'decisions_missing'],
  [FLOW_COPY.conditionSource, 'condition_source'],
  [FLOW_COPY.conditionUpstream, 'condition_upstream'],
  [FLOW_COPY.conditionValue, 'condition_value'],
  [FLOW_COPY.approvedBranch, 'approved_branch'],
  [FLOW_COPY.emitEvent, 'emit_event'],
  [FLOW_COPY.emitLoop, 'emit_loop'],
  [FLOW_COPY.waitEvent, 'wait_event'],
  [FLOW_COPY.httpsUrl, 'http_url'],
  [FLOW_COPY.urlHost, 'http_url'],
  [FLOW_COPY.urlCredentials, 'http_url'],
  [FLOW_COPY.callFlow, 'call_flow_missing'],
  [FLOW_COPY.foreachItems, 'foreach_items'],
  [FLOW_COPY.foreachItemsPath, 'foreach_items'],
  [CYCLE_MESSAGE, 'cycle'],
]);

/** A field of a flow trigger's draft that reads like a contract field. */
function asFieldLike(raw: unknown): ContractFieldLike | null {
  if (raw === null || typeof raw !== 'object') return null;
  const field = raw as Record<string, unknown>;
  if (typeof field.name !== 'string' || typeof field.type !== 'string') return null;
  const nested = Array.isArray(field.fields)
    ? field.fields.flatMap((child) => asFieldLike(child) ?? [])
    : undefined;
  return {
    name: field.name,
    type: field.type,
    ...(field.required === true ? { required: true } : {}),
    ...(typeof field.format === 'string' ? { format: field.format } : {}),
    ...(Array.isArray(field.options)
      ? { options: field.options.filter((o): o is string => typeof o === 'string') }
      : {}),
    ...(nested ? { fields: nested } : {}),
  };
}

/**
 * D-245: the inputs a "Called by a flow" trigger takes, read leniently from a draft or a
 * definition (no fields means none: `[]`). Undefined for other trigger kinds.
 */
export function flowTriggerInputFields(trigger: {
  readonly kind: string;
  readonly fields?: readonly unknown[] | undefined;
}): ContractFieldLike[] | undefined {
  if (trigger.kind !== 'flow') return undefined;
  return (trigger.fields ?? []).flatMap((raw) => asFieldLike(raw) ?? []);
}

interface GraphRefs {
  readonly nodes: readonly { readonly id: string; readonly type: string }[];
  readonly edges: readonly { readonly id: string }[];
}

function codeOf(path: readonly PropertyKey[], message: string, graph: GraphRefs): FlowIssueCode {
  const known = MESSAGE_CODES.get(message);
  if (known) return known;
  if (/^A [a-z]+ step has no [a-z]+ output\./.test(message)) return 'invalid_port';
  if (/^This Jev step has no \S+ output\.$/.test(message)) return 'invalid_port';
  const [head, index, part] = path;
  if (head === 'trigger') return message.includes('cron') ? 'trigger_cron' : 'trigger_config';
  if (head === 'nodes' && typeof index === 'number') {
    if (part === 'name') return 'step_name';
    if (part === 'cfg') {
      const node = graph.nodes[index];
      if (node?.type === 'trigger')
        return message.includes('cron') ? 'trigger_cron' : 'trigger_config';
      if (node?.type === 'http' && path[3] === 'url') return 'http_url';
      return 'step_config';
    }
  }
  return 'invalid_definition';
}

function fromZod(
  issue: { readonly path: readonly PropertyKey[]; readonly message: string },
  graph: GraphRefs,
  fallback: FlowIssueCode,
): FlowIssue {
  const { path, message } = issue;
  const [head, index] = path;
  const specific = codeOf(path, message, graph);
  const code = specific === 'invalid_definition' ? fallback : specific;
  let nodeId: string | undefined;
  let edgeId: string | undefined;
  if (head === 'nodes' && typeof index === 'number') nodeId = graph.nodes[index]?.id;
  if (head === 'edges' && typeof index === 'number') edgeId = graph.edges[index]?.id;
  if (head === 'trigger') nodeId = graph.nodes.find((n) => n.type === 'trigger')?.id;
  return {
    severity: 'error',
    code,
    message,
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(edgeId === undefined ? {} : { edgeId }),
    ...(path.length > 0 ? { path: path.map(String).join('.') } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Rules on the draft (they run whether or not the definition schema accepted it)

type DraftNode = FlowDraft['nodes'][number];

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

const issue = (
  severity: FlowIssueSeverity,
  code: FlowIssueCode,
  message: string,
  index: number,
  node: DraftNode,
  field?: string,
): FlowIssue => ({
  severity,
  code,
  message,
  nodeId: node.id,
  path: field === undefined ? `nodes.${index}` : `nodes.${index}.cfg.${field}`,
});

/** FR-64 warnings decidable from the draft alone. */
function graphWarnings(draft: FlowDraft): FlowIssue[] {
  const out: FlowIssue[] = [];
  const triggers = draft.nodes.filter((n) => n.type === 'trigger');
  const reachable =
    triggers.length === 1 && triggers[0] ? reachableFrom(draft, triggers[0].id) : null;
  const seenNames = new Map<string, number>();
  draft.nodes.forEach((node, i) => {
    if (reachable && !reachable.has(node.id)) {
      out.push(
        issue('warning', 'unreachable', FLOW_VALIDATION_COPY.unreachable(node.name), i, node),
      );
    }
    if (node.type === 'condition') {
      for (const port of NODE_PORTS.condition) {
        if (!draft.edges.some((e) => e.from === node.id && e.port === port)) {
          out.push(
            issue(
              'warning',
              'condition_branch_unconnected',
              FLOW_VALIDATION_COPY.branchUnconnected(port),
              i,
              node,
            ),
          );
        }
      }
    }
    if (node.type === 'knowledge') {
      const sources = node.cfg.sourceIds;
      if (!Array.isArray(sources) || sources.length === 0) {
        out.push(
          issue(
            'warning',
            'knowledge_no_sources',
            FLOW_VALIDATION_COPY.noSources,
            i,
            node,
            'sourceIds',
          ),
        );
      }
    }
    const name = node.name.trim();
    if (name !== '') {
      const key = name.toLowerCase();
      if (seenNames.has(key)) {
        out.push(
          issue(
            'warning',
            'duplicate_step_name',
            FLOW_VALIDATION_COPY.duplicateName(name),
            i,
            node,
          ),
        );
      } else {
        seenNames.set(key, i);
      }
    }
  });
  return out;
}

const RESERVED_OUTPUT_FIELDS = ['decision', 'reason', 'text'];

/** D-125: the same refusals the agent step makes, so a published step can always be answered. */
export function agentOutputSchemaProblem(
  outputSchema: unknown,
  compile?: (schema: Record<string, unknown>) => void,
): string | null {
  if (outputSchema === undefined) return null;
  if (outputSchema === null || typeof outputSchema !== 'object' || Array.isArray(outputSchema)) {
    return FLOW_VALIDATION_COPY.outputSchemaNotObject;
  }
  const schema = outputSchema as Record<string, unknown>;
  if (Object.keys(schema).length === 0) return null;
  const { type, properties, required } = schema;
  if (type !== undefined && type !== 'object') return FLOW_VALIDATION_COPY.outputSchemaNotObject;
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return FLOW_VALIDATION_COPY.outputSchemaNotObject;
  }
  const names = Object.keys(properties);
  if (names.some((name) => RESERVED_OUTPUT_FIELDS.includes(name))) {
    return FLOW_VALIDATION_COPY.outputSchemaReserved;
  }
  const list = required ?? [];
  if (!Array.isArray(list) || !list.every((r) => typeof r === 'string' && names.includes(r))) {
    return FLOW_VALIDATION_COPY.outputSchemaInvalid;
  }
  if (compile) {
    try {
      compile({ type: 'object', properties, required: list, additionalProperties: false });
    } catch {
      return FLOW_VALIDATION_COPY.outputSchemaInvalid;
    }
  }
  return null;
}

/**
 * FR-34: steps with a side effect that a run can reach from the trigger without passing a human
 * approval step, in definition order.
 */
export function sideEffectsBeforeApproval(
  draft: FlowDraft,
  readOnlyTools: ReadonlySet<string> = NO_TOOLS,
): DraftNode[] {
  const trigger = draft.nodes.find((n) => n.type === 'trigger');
  if (!trigger) return [];
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const stack = [trigger.id];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    const node = byId.get(id);
    if (!node || seen.has(id)) continue;
    seen.add(id);
    if (node.type === 'approval') continue;
    for (const edge of draft.edges) if (edge.from === id) stack.push(edge.to);
  }
  return draft.nodes.filter((n) => seen.has(n.id) && hasSideEffect(n, readOnlyTools));
}

const NO_TOOLS: ReadonlySet<string> = new Set();

/**
 * Whether one step acts outside Weir's own records (FR-34): the SIDE_EFFECT_STEP_TYPES, plus a
 * code step granted connections, since its calls through them go out (D-155).
 */
export function hasSideEffect(
  node: DraftNode,
  readOnlyTools: ReadonlySet<string> = NO_TOOLS,
): boolean {
  // D-314: a read-only connector tool that needs no approval only looks something up.
  if (node.type === 'mcp' && readOnlyTools.has(str(node.cfg.contract) ?? '')) return false;
  const effects: readonly string[] = SIDE_EFFECT_STEP_TYPES;
  if (effects.includes(node.type)) return true;
  if (node.type !== 'code') return false;
  const ids = (node.cfg as { connectionIds?: unknown }).connectionIds;
  return Array.isArray(ids) && ids.length > 0;
}

/**
 * D-237: a WhatsApp, SMS or email message step needs an active HubSpot connection that has the
 * channel in an inbox it answers: the chosen one, or any when none is chosen.
 */
export function hubspotMessageProblem(
  cfg: Readonly<Record<string, unknown>>,
  connections: ReadonlyMap<string, FlowValidationHubspot>,
): { code: FlowIssueCode; message: string; field: string } | null {
  const channel = str(cfg.channel);
  const noun = channel ? HUBSPOT_CHANNEL_NOUNS[channel] : undefined;
  if (!channel || !noun) return null;
  const chosen = str(cfg.hubspotConnectionId);
  if (!chosen) {
    const any = [...connections.values()].some(
      (c) => c.status === 'active' && c.channels.has(channel),
    );
    return any
      ? null
      : {
          code: 'hubspot_channel_unavailable',
          message: FLOW_VALIDATION_COPY.hubspotNone(noun),
          field: 'channel',
        };
  }
  const connection = connections.get(chosen);
  if (!connection) {
    return {
      code: 'hubspot_connection_missing',
      message: FLOW_VALIDATION_COPY.hubspotNotFound,
      field: 'hubspotConnectionId',
    };
  }
  if (connection.status !== 'active') {
    return {
      code: 'hubspot_channel_unavailable',
      message: FLOW_VALIDATION_COPY.hubspotInactive(connection.name),
      field: 'hubspotConnectionId',
    };
  }
  if (!connection.channels.has(channel)) {
    return {
      code: 'hubspot_channel_unavailable',
      message: FLOW_VALIDATION_COPY.hubspotNoChannel(connection.name, noun),
      field: 'hubspotConnectionId',
    };
  }
  const account = str(cfg.channelAccountId);
  if (account && connection.accounts.get(account) !== channel) {
    return {
      code: 'hubspot_channel_unavailable',
      message: FLOW_VALIDATION_COPY.hubspotAccountMissing(connection.name),
      field: 'channelAccountId',
    };
  }
  return null;
}

/** Rules that need the database (FR-34, FR-64 agent rules, D-12, D-13, D-18, D-125). */
function contextIssues(draft: FlowDraft, ctx: FlowValidationContext): FlowIssue[] {
  const out: FlowIssue[] = [];
  const { trigger } = draft;
  const triggerIndex = draft.nodes.findIndex((n) => n.type === 'trigger');
  const triggerNode = draft.nodes[triggerIndex];
  const triggerIssue = (
    severity: FlowIssueSeverity,
    code: FlowIssueCode,
    message: string,
    field: string,
  ): FlowIssue => ({
    severity,
    code,
    message,
    ...(triggerNode ? { nodeId: triggerNode.id } : {}),
    path: `trigger.${field}`,
  });

  if (trigger.kind === 'contract' && str(trigger.contractId)) {
    const contract = ctx.contractsById.get(trigger.contractId as string);
    if (!contract) {
      out.push(
        triggerIssue(
          'error',
          'contract_not_found',
          FLOW_VALIDATION_COPY.contractNotFound,
          'contractId',
        ),
      );
    } else {
      if (trigger.name !== contract.name) {
        out.push(
          triggerIssue(
            'error',
            'contract_mismatch',
            FLOW_VALIDATION_COPY.contractMismatch(contract.name),
            'name',
          ),
        );
      }
      if (contract.status === 'deprecated') {
        out.push(
          triggerIssue(
            'warning',
            'contract_deprecated',
            FLOW_VALIDATION_COPY.contractDeprecated(contract.name),
            'contractId',
          ),
        );
      }
      if (CONTRACT_RISK_RANK[contract.risk] >= CONTRACT_RISK_RANK[ctx.approvalTier]) {
        for (const step of sideEffectsBeforeApproval(draft, ctx.readOnlyTools)) {
          out.push(
            issue(
              'error',
              'approval_required',
              FLOW_VALIDATION_COPY.approvalRequired(contract.name, contract.risk, step.name),
              draft.nodes.indexOf(step),
              step,
            ),
          );
        }
      }
    }
  }
  if (trigger.kind === 'webhook' && str(trigger.name) && !ctx.webhookEvents.has(trigger.name)) {
    out.push(
      triggerIssue(
        'warning',
        'webhook_missing',
        FLOW_VALIDATION_COPY.webhookMissing(trigger.name),
        'name',
      ),
    );
  }

  draft.nodes.forEach((node, i) => {
    const { cfg } = node;
    if (node.type === 'jev' && ctx.jevReady === false) {
      out.push(issue('error', 'jev_not_set_up', FLOW_VALIDATION_COPY.jevNotSetUp, i, node));
    }
    if (node.type === 'agent') {
      const agentId = str(cfg.agentId);
      if (agentId) {
        const agent = ctx.agents.get(agentId);
        if (!agent) {
          out.push(
            issue(
              'error',
              'agent_not_found',
              FLOW_VALIDATION_COPY.agentNotFound,
              i,
              node,
              'agentId',
            ),
          );
        } else if (agent.kind === 'jev') {
          out.push(
            issue(
              'error',
              'agent_rules_based',
              FLOW_VALIDATION_COPY.agentRulesBased(agent.name),
              i,
              node,
              'agentId',
            ),
          );
        } else if (!agent.providerConnected) {
          out.push(
            issue(
              'error',
              'agent_provider_disconnected',
              FLOW_VALIDATION_COPY.providerDisconnected(agent.name, agent.providerLabel),
              i,
              node,
              'agentId',
            ),
          );
        } else if (agent.status !== 'active') {
          out.push(
            issue(
              'warning',
              'agent_paused',
              FLOW_VALIDATION_COPY.agentPaused(agent.name),
              i,
              node,
              'agentId',
            ),
          );
        }
      }
      const problem = agentOutputSchemaProblem(cfg.outputSchema, ctx.compileJsonSchema);
      if (problem) {
        out.push(issue('error', 'agent_output_schema', problem, i, node, 'outputSchema'));
      }
    }
    if (node.type === 'message' && ctx.hubspotConnections) {
      const problem = hubspotMessageProblem(cfg, ctx.hubspotConnections);
      if (problem) out.push(issue('error', problem.code, problem.message, i, node, problem.field));
      else if (cfg.channel === 'whatsapp') {
        out.push(
          issue(
            'warning',
            'hubspot_whatsapp_api',
            FLOW_VALIDATION_COPY.hubspotWhatsapp,
            i,
            node,
            'channel',
          ),
        );
      }
    }
    if (node.type === 'knowledge' && Array.isArray(cfg.sourceIds)) {
      const missing = cfg.sourceIds.some(
        (id) => typeof id === 'string' && !ctx.knowledgeSourceIds.has(id),
      );
      if (missing) {
        out.push(
          issue(
            'warning',
            'knowledge_source_missing',
            FLOW_VALIDATION_COPY.sourceMissing,
            i,
            node,
            'sourceIds',
          ),
        );
      }
    }
    if (node.type === 'emit') {
      const event = str(cfg.event);
      const data = cfg.data;
      const noData =
        data === undefined ||
        (data !== null && typeof data === 'object' && Object.keys(data).length === 0);
      const contract = event ? ctx.contractsByName.get(event) : undefined;
      if (
        noData &&
        contract &&
        contract.status === 'active' &&
        contract.requiredFields.length > 0
      ) {
        out.push(
          issue(
            'warning',
            'emit_no_data',
            FLOW_VALIDATION_COPY.emitNoData(contract.name, contract.requiredFields),
            i,
            node,
            'data',
          ),
        );
      }
    }
    if (node.type === 'subflow' || node.type === 'foreach') out.push(...callIssues(node, i, ctx));
  });
  return out;
}

/** D-245, D-248: the flow a Run flow or For each step runs, and the inputs it is given. */
function callIssues(node: DraftNode, i: number, ctx: FlowValidationContext): FlowIssue[] {
  const flowId = str(node.cfg.flowId);
  if (!flowId || !ctx.flows) return [];
  if (flowId === ctx.flowId) {
    return [issue('error', 'call_self', FLOW_VALIDATION_COPY.callSelf, i, node, 'flowId')];
  }
  const called = ctx.flows.get(flowId);
  if (!called) {
    return [
      issue(
        'error',
        'call_flow_not_found',
        FLOW_VALIDATION_COPY.callFlowNotFound,
        i,
        node,
        'flowId',
      ),
    ];
  }
  if (!(CALLABLE_TRIGGER_KINDS as readonly string[]).includes(called.triggerKind)) {
    return [
      issue(
        'error',
        'call_not_callable',
        FLOW_VALIDATION_COPY.callNotCallable(called.name),
        i,
        node,
        'flowId',
      ),
    ];
  }
  const out: FlowIssue[] = [];
  if (!called.published) {
    out.push(
      issue(
        'error',
        'call_unpublished',
        FLOW_VALIDATION_COPY.callUnpublished(called.name),
        i,
        node,
        'flowId',
      ),
    );
  } else if (called.status === 'paused') {
    out.push(
      issue(
        'warning',
        'call_flow_paused',
        FLOW_VALIDATION_COPY.callPaused(called.name),
        i,
        node,
        'flowId',
      ),
    );
  }
  if (!called.fields) return out;
  const input =
    node.cfg.input !== null && typeof node.cfg.input === 'object' && !Array.isArray(node.cfg.input)
      ? (node.cfg.input as Record<string, unknown>)
      : {};
  const names = new Set(called.fields.map((field) => field.name));
  for (const field of called.fields) {
    if (field.required === true && str(input[field.name]) === undefined) {
      out.push(
        issue(
          'error',
          'call_input_missing',
          FLOW_COPY.callInput(field.name),
          i,
          node,
          `input.${field.name}`,
        ),
      );
    }
  }
  for (const key of Object.keys(input)) {
    if (!names.has(key)) {
      out.push(
        issue(
          'error',
          'call_input_unknown',
          FLOW_VALIDATION_COPY.callInputUnknown(key, called.name),
          i,
          node,
          `input.${key}`,
        ),
      );
    }
  }
  return out;
}

/** D-153: template references to missing or later steps, missing fields and mistyped values. */
function referenceIssues(draft: FlowDraft, ctx?: FlowValidationContext): FlowIssue[] {
  const contractId = str(draft.trigger.contractId);
  const valueCtx: ValueSchemaContext = {
    triggerFields:
      draft.trigger.kind === 'contract' && contractId
        ? ctx?.contractsById.get(contractId)?.fields
        : flowTriggerInputFields(draft.trigger),
    contractFields: (event) => ctx?.contractsByName.get(event)?.fields,
    calledFlowFields: (flowId) => ctx?.flows?.get(flowId)?.fields,
  };
  const index = new Map(draft.nodes.map((n, i) => [n.id, i]));
  return templateReferenceProblems(draft, valueCtx).map((problem) => ({
    severity: 'error',
    code: problem.code,
    message: problem.message,
    nodeId: problem.nodeId,
    path: `nodes.${index.get(problem.nodeId) ?? 0}.cfg.${problem.setting}`,
  }));
}

// ---------------------------------------------------------------------------------------------

function result(issues: FlowIssue[], definition?: FlowDefinition): FlowValidation {
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return {
    ok: errors.length === 0,
    issues: [...errors, ...warnings],
    errors,
    warnings,
    ...(definition === undefined ? {} : { definition }),
  };
}

/**
 * Validates a flow draft or definition (FR-64, FR-34). Errors block publish; warnings do not.
 * With `context`, the database-dependent rules run too (the publish service always passes one).
 */
export function validateFlow(input: unknown, context?: FlowValidationContext): FlowValidation {
  const draft = flowDraftSchema.safeParse(input);
  if (!draft.success) {
    const raw = (input ?? {}) as Partial<GraphRefs>;
    const graph: GraphRefs = {
      nodes: Array.isArray(raw.nodes) ? raw.nodes : [],
      edges: Array.isArray(raw.edges) ? raw.edges : [],
    };
    return result(draft.error.issues.map((i) => fromZod(i, graph, 'invalid_draft')));
  }
  const parsed = flowDefinitionSchema.safeParse(input);
  const issues: FlowIssue[] = parsed.success
    ? []
    : parsed.error.issues.map((i) => fromZod(i, draft.data, 'invalid_definition'));
  if (context) {
    // A field the schema already refused is not reported twice (for example a malformed agent ID).
    const reported = new Set(issues.map((i) => i.path));
    issues.push(...contextIssues(draft.data, context).filter((i) => !reported.has(i.path)));
  }
  issues.push(...referenceIssues(draft.data, context));
  issues.push(...graphWarnings(draft.data));
  return result(issues, parsed.success ? parsed.data : undefined);
}

/** Field issues for `ValidationFailed` (the publish refusal lists the errors only). */
export function flowErrorsAsFieldIssues(
  validation: FlowValidation,
): { path: string; message: string }[] {
  return validation.errors.map((i) => ({ path: i.path ?? 'definition', message: i.message }));
}
