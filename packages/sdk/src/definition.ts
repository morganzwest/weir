// The flow definition the SDK builds (SPEC §6.3). These types mirror the platform's definition
// schema (`flowDefinitionSchema` in @weir/schemas) so the published package has no runtime
// dependency on the monorepo; the SDK's tests parse every built definition with that schema.

/** `flow` is "Called by a flow": only a Run flow or For each step starts it (D-245). */
export type TriggerKind = 'contract' | 'event' | 'webhook' | 'schedule' | 'flow';

export type NodeType =
  | 'trigger'
  | 'record'
  | 'http'
  | 'message'
  | 'code'
  | 'agent'
  | 'knowledge'
  | 'condition'
  | 'delay'
  | 'wait'
  | 'approval'
  | 'emit'
  | 'mcp'
  /** D-244: "Run flow" starts another flow as a child run. */
  | 'subflow'
  /** D-247: "For each" runs another flow once per list item. */
  | 'foreach'
  /** D-278: hands the run's conversation (or the run) to people. */
  | 'handoff'
  /** D-309: asks Jev, TypeSafe's decision model; may route on one answer. */
  | 'jev';

/** D-309: `yes`, `no`, `other` and `choice:<option>` are a Jev step's routing ports. */
export type EdgePort =
  | 'out'
  | 'true'
  | 'false'
  | 'approved'
  | 'rejected'
  | 'yes'
  | 'no'
  | 'other'
  | `choice:${string}`;

export interface FlowTrigger {
  kind: TriggerKind;
  /** Event name, for example `guest.checkin.early_request`. */
  name: string;
  /** Contract triggers only (`ctr_…`). */
  contractId?: string;
  /** Schedule triggers only: five-field cron. */
  cron?: string;
  /** Optional filter on the trigger event (D-14). */
  filter?: string;
  /** Called-by-a-flow triggers only: the inputs it takes, as contract fields (D-245). */
  fields?: TriggerField[];
}

/** A contract field (FR-30, D-221): the inputs of a "Called by a flow" trigger. */
export interface TriggerField {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'enum' | 'list' | 'object';
  required?: boolean;
  description?: string;
  options?: string[];
  format?: 'date' | 'time' | 'date-time' | 'email';
  /** What a list holds, for example `{ type: 'string' }`. */
  items?: TriggerFieldItem;
  fields?: TriggerField[];
}

/** The items of a list field (D-221). */
export interface TriggerFieldItem {
  type: 'string' | 'number' | 'boolean' | 'enum' | 'object';
  options?: string[];
  format?: 'date' | 'time' | 'date-time' | 'email';
  fields?: TriggerField[];
}

export interface FlowSettings {
  retries: number;
  timeoutMinutes: number;
  concurrency: number;
  /** A template evaluated on the trigger event; empty turns the check off. */
  idempotency: string;
  /** D-278: a failed run hands its conversation (or the run) to people. Off when omitted. */
  handoffOnFailure?: boolean;
}

export interface FlowNode {
  id: string;
  type: NodeType;
  name: string;
  x: number;
  y: number;
  cfg: Record<string, unknown>;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  port: EdgePort;
}

export interface FlowDefinition {
  schemaVersion: 1;
  trigger: FlowTrigger;
  settings: FlowSettings;
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/** Output ports per node type, in display order (SPEC FR-61). */
export const NODE_PORTS: Readonly<Record<NodeType, readonly EdgePort[]>> = {
  trigger: ['out'],
  record: ['out'],
  http: ['out'],
  message: ['out'],
  code: ['out'],
  agent: ['out'],
  knowledge: ['out'],
  condition: ['true', 'false'],
  delay: ['out'],
  wait: ['out'],
  approval: ['approved', 'rejected'],
  emit: ['out'],
  mcp: ['out'],
  subflow: ['out'],
  foreach: ['out'],
  handoff: ['out'],
  // D-309: without a router; with one, yes and no, or one choice port per option plus other.
  jev: ['out'],
};

const TRIGGER_LABELS: Record<TriggerKind, string> = {
  contract: 'Contract',
  event: 'Event',
  webhook: 'Webhook',
  schedule: 'Schedule',
  flow: 'Called by a flow',
};

/** Default name of the trigger step, as the builder writes it: `Contract: x`, `Schedule: 0 7 * * *`. */
export function triggerStepName(trigger: Pick<FlowTrigger, 'kind' | 'name' | 'cron'>): string {
  const what = trigger.kind === 'schedule' ? (trigger.cron ?? trigger.name) : trigger.name;
  return `${TRIGGER_LABELS[trigger.kind]}: ${what}`.slice(0, 80);
}

/** Connection IDs as the builder writes them: `{from}-{to}-{port}`. */
export const edgeIdFor = (from: string, to: string, port: EdgePort): string =>
  `${from}-${to}-${port}`;
