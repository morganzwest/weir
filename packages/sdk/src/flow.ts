// Flows in code (SPEC FR-63, D-186). `flow(options, build)` describes a flow the same way the
// canvas does: `build` runs once, synchronously, when `toDefinition()` is called, and every
// `step.*` call adds a step after the previous one. Conditions and approvals end the current line
// of steps; their branches are callbacks. A step given an `id` that already exists is the same
// step reached again (branches that meet), so its settings must match.
//
// Nothing here runs a flow: `toDefinition()` returns the versioned definition (SPEC §6.3) that the
// platform validates, stores and runs.

import {
  type EdgePort,
  edgeIdFor,
  type FlowDefinition,
  type FlowEdge,
  type FlowNode,
  type FlowSettings,
  type FlowTrigger,
  NODE_PORTS,
  type NodeType,
  type TriggerField,
  triggerStepName,
} from './definition';
import { WeirSdkError } from './errors';
import { type Expr, isRef, makeRef, type Ref, refInfo, stepsRoot } from './refs';

// ---------------------------------------------------------------------------------------------
// Triggers

export interface TriggerOptions {
  /** Optional filter on the trigger event (D-14), for example `data.channel == "sms"`. */
  filter?: string;
  /** Name of the trigger step; defaults to `Contract: {name}` and the like. */
  stepName?: string;
  /** ID of the trigger step; defaults to `n1`. */
  stepId?: string;
}

export interface TriggerSpec extends FlowTrigger {
  readonly stepName?: string;
  readonly stepId?: string;
}

function trigger(base: FlowTrigger, options: TriggerOptions | undefined): TriggerSpec {
  const spec: TriggerSpec = { ...base };
  if (options?.filter !== undefined) spec.filter = options.filter;
  return {
    ...spec,
    ...(options?.stepName === undefined ? {} : { stepName: options.stepName }),
    ...(options?.stepId === undefined ? {} : { stepId: options.stepId }),
  };
}

/** Started by a call to a contract (`POST /v1/contracts/{name}` or an agent's tool call). */
export const contract = (
  name: string,
  options: TriggerOptions & { contractId: string },
): TriggerSpec => trigger({ kind: 'contract', name, contractId: options.contractId }, options);

/** Started by an event published to the workspace. */
export const event = (name: string, options?: TriggerOptions): TriggerSpec =>
  trigger({ kind: 'event', name }, options);

/** Started by a signed inbound webhook that publishes `name`. */
export const webhook = (name: string, options?: TriggerOptions): TriggerSpec =>
  trigger({ kind: 'webhook', name }, options);

/** Started on a schedule. `name` is the event the schedule publishes, for example `schedule.daily_digest`. */
export const cron = (expression: string, options: TriggerOptions & { name: string }): TriggerSpec =>
  trigger({ kind: 'schedule', name: options.name, cron: expression }, options);

/**
 * Started only by a Run flow or For each step of another flow (D-245). `name` names the call
 * events, for example `flow.unit_check`; `fields` are the inputs a call gives it.
 */
export const called = (
  name: string,
  options?: TriggerOptions & { fields?: TriggerField[] },
): TriggerSpec =>
  trigger(
    {
      kind: 'flow',
      name,
      ...(options?.fields && options.fields.length > 0 ? { fields: options.fields } : {}),
    },
    options,
  );

// ---------------------------------------------------------------------------------------------
// Step options. Field names are the definition's (SPEC §6.3), so code and the Definition view
// read the same. Text that the platform treats as a template also takes references.

interface StepBase {
  /** Stable step ID (for example `n4`). Optional: steps without one are numbered in order. */
  id?: string;
}

interface Retries {
  /** Retries for this step; the flow's setting applies when omitted. */
  retries?: number;
}

export interface RecordOptions extends StepBase, Retries {
  connector: string;
  op: 'get' | 'create' | 'update' | 'delete';
  object: string;
  key?: Expr;
  fields?: Record<string, Expr>;
  /** A JSON object: the record this step returns when a test run simulates it. */
  sampleResponse?: string;
}

export interface HttpOptions extends StepBase, Retries {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: Expr;
  connectionId?: string;
  headers?: Record<string, Expr>;
  body?: Expr;
  /** JSON or text: the response body this step returns when a test run simulates it. */
  sampleResponse?: string;
}

export interface MessageOptions extends StepBase, Retries {
  channel: 'conversation' | 'whatsapp' | 'sms' | 'email' | 'webchat';
  to: Expr;
  template: Expr;
}

export interface CodeOptions extends StepBase, Retries {
  /** The module the sandbox runs: `export default async ({ event, steps }) => { … }`. */
  source: string;
  timeoutMs?: number;
  connectionIds?: string[];
}

export interface AgentOptions extends StepBase, Retries {
  agentId: string;
  instruction: string;
  decisions: string[];
  outputSchema?: Record<string, unknown>;
}

export interface RetrieveOptions extends StepBase {
  sourceIds: string[];
  query: Expr;
  topK: number;
}

export interface WaitOptions extends StepBase {
  event: string;
  /** `correlationId`, or a data path such as `data.reservationId`. */
  match: string;
  timeout: string;
}

export interface EmitOptions extends StepBase {
  event: string;
  data?: Record<string, Expr>;
  topic?: string;
}

export interface McpOptions extends StepBase, Retries {
  /** The connector tool's contract, for example `pms.get_availability`. */
  contract: string;
  args?: Record<string, Expr>;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface RunFlowOptions extends StepBase {
  /** The flow to run (`flw_…`): a "Called by a flow" or contract flow (D-245). */
  flowId: string;
  /** One value per input of the called flow. */
  input?: Record<string, Expr>;
  /** `wait` (default) until the child run finishes, or `detach` and move on (D-246). */
  mode?: 'wait' | 'detach';
  /** A child that does not complete fails this step (`fail`, default) or is reported (D-246). */
  onFailure?: 'fail' | 'continue';
}

export interface ForEachOptions extends StepBase {
  /** The list to go through: one reference, such as `lookup.units` (D-247). */
  items: Expr;
  /** The flow to run once per item. */
  flowId: string;
  /** One value per input of the called flow; may read `item`, the item the run is for. */
  input?: Record<string, Expr>;
  /** Child runs at once, 1 to 20 (default 5). */
  concurrency?: number;
  /** Most items, 1 to 100 (default 100); a longer list fails the step. */
  maxItems?: number;
  /** One failed item fails the step (`fail`, default) or is reported (`continue`). */
  onItemFailure?: 'fail' | 'continue';
}

export interface ConditionOptions extends StepBase {
  /** The step whose result is compared: its handle, or its step ID. */
  step: Ref | string;
  /** Path in that step's result, for example `decision`. */
  field: string;
  op: 'eq' | 'neq' | 'in';
  value: string | string[];
}

export interface ApprovalOptions extends StepBase {
  title: Expr;
  role: 'approver' | 'admin' | 'owner';
  approverGroupId?: string;
  sla: string;
}

type Branch = () => void;

export interface StepApi {
  record(name: string, options: RecordOptions): Ref;
  http(name: string, options: HttpOptions): Ref;
  message(name: string, options: MessageOptions): Ref;
  /** A code step (sandboxed TypeScript). */
  run(name: string, options: CodeOptions): Ref;
  agent(name: string, options: AgentOptions): Ref;
  /** A knowledge step: hybrid retrieval over the given sources. */
  retrieve(name: string, options: RetrieveOptions): Ref;
  /** A delay: `15m`, `PT2H`, or `until {{ … }} - P3D`. */
  sleep(name: string, duration: Expr, options?: StepBase): Ref;
  waitForEvent(name: string, options: WaitOptions): Ref;
  emit(name: string, options: EmitOptions): Ref;
  /** A connector tool of an MCP server (T7.10). */
  mcp(name: string, options: McpOptions): Ref;
  /** Runs another flow as a child run (D-244). */
  runFlow(name: string, options: RunFlowOptions): Ref;
  /** Runs another flow once per list item, as child runs, and waits for all (D-247). */
  forEach(name: string, options: ForEachOptions): Ref;
  condition(
    name: string,
    options: ConditionOptions,
    branches: { true?: Branch; false?: Branch },
  ): Ref;
  approval(
    name: string,
    options: ApprovalOptions,
    branches: { approved?: Branch; rejected?: Branch },
  ): Ref;
}

export interface FlowContext {
  /** The trigger event: `event.data.reservationId`, `event.id`, `event.correlationId`. */
  readonly event: Ref;
  /** Any step's result by name: `steps["Compose reply"].text`. */
  readonly steps: Readonly<Record<string, Ref>>;
  /** The run: `run.id`, `run.correlationId`. */
  readonly run: Ref;
  /** The list item a For each child is for: only a For each step's `input` may read it. */
  readonly item: Ref;
  readonly step: StepApi;
}

export interface FlowOptions {
  /** The flow's ID once it exists (`flw_…`). Not part of the definition. */
  id?: string;
  name: string;
  description?: string;
  trigger: TriggerSpec;
  /** Retries per step, 0 to 10 (default 3). */
  retries?: number;
  /** Run timeout: minutes, or `"30m"`, `"4h"`, `"2d"` (default 30 minutes). */
  timeout?: number | string;
  /** Runs at once; extra runs queue (default 20). */
  concurrency?: number;
  /** Duplicate keys within the policy window are dropped. */
  idempotencyKey?: Expr | ((event: Ref) => Expr);
}

export interface Flow {
  readonly id: string | undefined;
  readonly name: string;
  readonly description: string | undefined;
  /** Builds the versioned definition. Throws WeirSdkError when the code cannot become one. */
  toDefinition(): FlowDefinition;
}

// ---------------------------------------------------------------------------------------------
// Building

/** Layout of steps that have no position: the builder's grid (trigger at 400, 40). */
const LAYOUT = { x: 400, y: 40, dy: 140, dx: 320 } as const;

interface Draft {
  key: number;
  id: string | undefined;
  type: NodeType;
  name: string;
  cfg: Record<string, unknown>;
  x: number;
  y: number;
  /** Condition source, resolved to a step ID at the end. */
  source?: Ref | string;
}

interface Link {
  from: number;
  to: number;
  port: EdgePort;
}

interface Scope {
  cursor: { from: number; port: EdgePort } | null;
  /** Set after a condition or approval: later steps belong in its branches. */
  closedBy: string | null;
}

const SCHEMA_KEYS = new Set(['outputSchema', 'inputSchema']);

/** Turns references into template text, deeply, and drops undefined fields. */
function toConfigValue(value: unknown, where: string): unknown {
  if (isRef(value)) return String(value);
  if (Array.isArray(value)) return value.map((item) => toConfigValue(item, where));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = SCHEMA_KEYS.has(key) ? structuredClone(item) : toConfigValue(item, where);
    }
    return out;
  }
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new WeirSdkError(`${where}: settings must be text, numbers, lists or objects.`);
  }
  return value;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    return (
      ak.length === bk.length &&
      ak.every((k) =>
        sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
      )
    );
  }
  return false;
}

function timeoutMinutes(timeout: number | string | undefined): number {
  if (timeout === undefined) return 30;
  if (typeof timeout === 'number') return timeout;
  const match = /^\s*(\d+)\s*(m|h|d)\s*$/.exec(timeout);
  if (!match) throw new WeirSdkError(`timeout "${timeout}" is not minutes, hours or days.`);
  const n = Number(match[1]);
  return match[2] === 'm' ? n : match[2] === 'h' ? n * 60 : n * 1440;
}

function idempotencyText(key: FlowOptions['idempotencyKey']): string {
  const value = typeof key === 'function' ? key(makeRef('event', [])) : key;
  if (value === undefined) return '';
  return String(value);
}

class FlowBuilder implements Flow {
  readonly id: string | undefined;
  readonly name: string;
  readonly description: string | undefined;
  readonly #options: FlowOptions;
  readonly #build: (context: FlowContext) => void;

  constructor(options: FlowOptions, build: (context: FlowContext) => void) {
    this.#options = options;
    this.#build = build;
    this.id = options.id;
    this.name = options.name;
    this.description = options.description;
  }

  toDefinition(): FlowDefinition {
    const { trigger: spec } = this.#options;
    const { stepName, stepId, ...triggerFields } = spec;
    const triggerCfg: FlowTrigger = { ...triggerFields };
    const drafts: Draft[] = [];
    const links: Link[] = [];
    const scopes: Scope[] = [];

    const triggerDraft: Draft = {
      key: 0,
      id: stepId ?? 'n1',
      type: 'trigger',
      name: stepName ?? triggerStepName(triggerCfg),
      cfg: { ...triggerCfg },
      x: LAYOUT.x,
      y: LAYOUT.y,
    };
    drafts.push(triggerDraft);

    const link = (from: number, to: number, port: EdgePort, name: string) => {
      const taken = links.find((l) => l.from === from && l.port === port);
      if (taken) {
        if (taken.to === to) return;
        throw new WeirSdkError(
          `"${name}" follows a step output that already leads to another step. Give the shared step an id to reach it again.`,
        );
      }
      links.push({ from, to, port });
    };

    const add = (type: NodeType, name: string, options: object, source?: Ref | string): Ref => {
      const scope = scopes.at(-1);
      if (!scope) {
        throw new WeirSdkError(`"${name}": add steps inside the flow function only.`);
      }
      if (scope.closedBy !== null) {
        throw new WeirSdkError(
          `"${name}" comes after "${scope.closedBy}". Steps after a condition or approval go inside its branches.`,
        );
      }
      if (typeof name !== 'string' || name.trim() === '') {
        throw new WeirSdkError(`A ${type} step needs a name.`);
      }
      const { id, step: _source, ...rest } = options as Record<string, unknown> & { id?: string };
      if (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
        throw new WeirSdkError(`"${name}": step IDs are 1 to 64 letters, digits, - or _.`);
      }
      const cfg = toConfigValue(rest, `"${name}"`) as Record<string, unknown>;
      const parent = scope.cursor ? drafts[scope.cursor.from] : undefined;
      let node = id === undefined ? undefined : drafts.find((d) => d.id === id);
      if (node) {
        const sameSource = sourceKey(node.source) === sourceKey(source);
        if (node.type !== type || node.name !== name || !sameValue(node.cfg, cfg) || !sameSource) {
          throw new WeirSdkError(
            `Step ${id} is declared twice with different settings ("${node.name}" and "${name}").`,
          );
        }
      } else {
        const ports = parent ? NODE_PORTS[parent.type] : ['out'];
        const side = scope.cursor && ports.indexOf(scope.cursor.port) > 0 ? 1 : 0;
        node = {
          key: drafts.length,
          id,
          type,
          name,
          cfg,
          x: (parent?.x ?? LAYOUT.x) + side * LAYOUT.dx,
          y: (parent?.y ?? LAYOUT.y) + LAYOUT.dy,
          ...(source === undefined ? {} : { source }),
        };
        drafts.push(node);
      }
      if (scope.cursor) link(scope.cursor.from, node.key, scope.cursor.port, name);
      scope.cursor = { from: node.key, port: 'out' };
      return makeRef('steps', [name], node.key);
    };

    const branch = (from: Ref, ports: readonly [EdgePort, Branch | undefined][], name: string) => {
      const key = refInfo(from)?.stepKey as number;
      const scope = scopes.at(-1) as Scope;
      scope.closedBy = name;
      for (const [port, run] of ports) {
        if (run === undefined) continue;
        if (typeof run !== 'function') {
          throw new WeirSdkError(`"${name}": the ${port} branch must be a function.`);
        }
        scopes.push({ cursor: { from: key, port }, closedBy: null });
        const result: unknown = run();
        scopes.pop();
        if (result instanceof Promise) {
          throw new WeirSdkError(`"${name}": branches describe steps and cannot be async.`);
        }
      }
    };

    const step: StepApi = {
      record: (name, o) => add('record', name, { ...o, key: o.key ?? '' }),
      http: (name, o) => add('http', name, o),
      message: (name, o) => add('message', name, o),
      run: (name, o) => add('code', name, o),
      agent: (name, o) => add('agent', name, o),
      retrieve: (name, o) => add('knowledge', name, o),
      sleep: (name, duration, o) => add('delay', name, { ...o, duration }),
      waitForEvent: (name, o) => add('wait', name, o),
      emit: (name, o) => add('emit', name, o),
      mcp: (name, o) => add('mcp', name, o),
      runFlow: (name, o) => add('subflow', name, o),
      forEach: (name, o) => add('foreach', name, o),
      condition: (name, o, branches) => {
        const { step: source, ...rest } = o;
        const handle = add('condition', name, { ...rest, stepNodeId: '' }, source);
        branch(
          handle,
          [
            ['true', branches?.true],
            ['false', branches?.false],
          ],
          name,
        );
        return handle;
      },
      approval: (name, o, branches) => {
        const handle = add('approval', name, o);
        branch(
          handle,
          [
            ['approved', branches?.approved],
            ['rejected', branches?.rejected],
          ],
          name,
        );
        return handle;
      },
    };

    scopes.push({ cursor: { from: 0, port: 'out' }, closedBy: null });
    const result: unknown = this.#build({
      event: makeRef('event', []),
      steps: stepsRoot(),
      run: makeRef('run', []),
      item: makeRef('item', []),
      step,
    });
    scopes.pop();
    if (result instanceof Promise) {
      throw new WeirSdkError(
        'The flow function describes steps and cannot be async: call step.* without await.',
      );
    }

    // Step IDs: given ones are kept, the rest are numbered n2, n3, … in order, skipping taken IDs.
    const taken = new Set(drafts.flatMap((d) => (d.id === undefined ? [] : [d.id])));
    let next = 1;
    for (const draft of drafts) {
      if (draft.id !== undefined) continue;
      do next += 1;
      while (taken.has(`n${next}`));
      draft.id = `n${next}`;
      taken.add(draft.id);
    }
    const idOf = (key: number) => drafts[key]?.id as string;

    const byName = new Map<string, Draft[]>();
    for (const draft of drafts) byName.set(draft.name, [...(byName.get(draft.name) ?? []), draft]);

    const nodes: FlowNode[] = drafts.map((draft) => {
      let cfg = draft.cfg;
      if (draft.type === 'condition') {
        cfg = { stepNodeId: resolveSource(draft, byName, idOf), ...withoutStepNode(cfg) };
      }
      return {
        id: idOf(draft.key),
        type: draft.type,
        name: draft.name,
        x: draft.x,
        y: draft.y,
        cfg,
      };
    });
    const edges: FlowEdge[] = links.map((l) => ({
      id: edgeIdFor(idOf(l.from), idOf(l.to), l.port),
      from: idOf(l.from),
      to: idOf(l.to),
      port: l.port,
    }));

    const options = this.#options;
    const settings: FlowSettings = {
      retries: options.retries ?? 3,
      timeoutMinutes: timeoutMinutes(options.timeout),
      concurrency: options.concurrency ?? 20,
      idempotency: idempotencyText(options.idempotencyKey),
    };
    return { schemaVersion: 1, trigger: triggerCfg, settings, nodes, edges };
  }
}

function withoutStepNode(cfg: Record<string, unknown>): Record<string, unknown> {
  const { stepNodeId: _ignored, ...rest } = cfg;
  return rest;
}

function sourceKey(source: Ref | string | undefined): string {
  if (source === undefined) return '';
  if (typeof source === 'string') return `id:${source}`;
  const info = refInfo(source);
  return info?.stepKey === undefined ? `ref:${String(source)}` : `key:${info.stepKey}`;
}

function resolveSource(
  draft: Draft,
  byName: ReadonlyMap<string, Draft[]>,
  idOf: (key: number) => string,
): string {
  const source = draft.source;
  if (typeof source === 'string') return source;
  const info = refInfo(source);
  if (info?.stepKey !== undefined) return idOf(info.stepKey);
  // `steps["Name"]`: the step with that name.
  const named = info?.root === 'steps' ? String(info.segments[0] ?? '') : '';
  const matches = byName.get(named) ?? [];
  if (info?.segments.length !== 1 || matches.length !== 1 || !matches[0]) {
    throw new WeirSdkError(
      `"${draft.name}": the condition's step must be a step handle, steps["Name"] of one step, or a step ID.`,
    );
  }
  return idOf(matches[0].key);
}

/**
 * Defines a flow. `build` describes the steps; it runs when `toDefinition()` is called.
 *
 * ```ts
 * export default flow({ name: "Guest reply", trigger: event("guest.reply.requested") }, ({ event, step }) => {
 *   const reply = step.agent("Compose reply", { agentId: "ag_…", instruction: "…", decisions: ["composed"] });
 *   step.message("Send", { channel: "conversation", to: event.data.conversationId, template: reply.text });
 * });
 * ```
 */
export function flow(options: FlowOptions, build: (context: FlowContext) => void): Flow {
  return new FlowBuilder(options, build);
}
