// Flow graph helpers (SPEC FR-61, FR-64, FR-70, D-10): node types and their output ports,
// next-node selection by port, reachability, ancestors and cycle detection. They work on the
// minimal graph shape so drafts, published definitions and run snapshots can all use them.

import { ValidationFailed } from './errors';

/** SPEC FR-61 node types. */
export const NODE_TYPES = [
  'trigger',
  'record',
  'http',
  'message',
  'code',
  'agent',
  'knowledge',
  'condition',
  'delay',
  'wait',
  'approval',
  'emit',
  // T7.10: a tool of a connected MCP server, called as its connector contract.
  'mcp',
  // D-244: "Run flow" starts a published flow as a child run; "For each" runs one per list item.
  'subflow',
  'foreach',
  // D-278: hands the run's conversation (or the run) to people.
  'handoff',
  // D-309: asks Jev, TypeSafe's decision model, typed questions; may route on one answer.
  'jev',
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

/** Every fixed output port name (SPEC §6.3 edges; D-309 adds yes, no and other for Jev). */
export const EDGE_PORTS = [
  'out',
  'true',
  'false',
  'approved',
  'rejected',
  'yes',
  'no',
  'other',
] as const;
export type StaticEdgePort = (typeof EDGE_PORTS)[number];
/** D-309: a Jev step routing on a choice leaves through `choice:<option>`. */
export type ChoicePort = `choice:${string}`;
export type EdgePort = StaticEdgePort | ChoicePort;

/** `choice:<option>`: the option name rules of Jev (snake_case, at most 40 characters). */
export const CHOICE_PORT_PATTERN = /^choice:[a-z][a-z0-9_]{0,39}$/;
export const choicePort = (option: string): ChoicePort => `choice:${option}`;
export const isChoicePort = (port: string): port is ChoicePort => CHOICE_PORT_PATTERN.test(port);
/** The option of a `choice:<option>` port, or null. */
export const choiceOfPort = (port: string): string | null =>
  isChoicePort(port) ? port.slice('choice:'.length) : null;
/** Any port name an edge may carry. */
export const isEdgePort = (port: string): port is EdgePort =>
  (EDGE_PORTS as readonly string[]).includes(port) || isChoicePort(port);

/**
 * SPEC FR-61: output ports per node type, in display order (left to right). A Jev step's ports
 * depend on its router (`jevPortsOf`); without one it has `out`.
 */
export const NODE_PORTS: Readonly<Record<NodeType, readonly StaticEdgePort[]>> = {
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
  jev: ['out'],
};

/**
 * True when a step of `type` may have an output called `port`. For a Jev step any routing port
 * is accepted here (`out`, `yes`, `no`, `other`, `choice:<option>`); the definition schema checks
 * them against the step's router (`jevPortsOf`).
 */
export const isPortOf = (type: NodeType, port: string): port is EdgePort => {
  if (type === 'jev') {
    return (
      port === 'out' || port === 'yes' || port === 'no' || port === 'other' || isChoicePort(port)
    );
  }
  return (NODE_PORTS[type] as readonly string[]).includes(port);
};

/** The smallest node and edge shapes the helpers need. */
export interface GraphNode {
  readonly id: string;
  readonly type: NodeType;
}
export interface GraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly port: EdgePort;
}
export interface FlowGraph<N extends GraphNode = GraphNode, E extends GraphEdge = GraphEdge> {
  readonly nodes: readonly N[];
  readonly edges: readonly E[];
}

/** D-10 copy: a definition with a cycle cannot be published. */
export const CYCLE_MESSAGE =
  'This flow loops back to an earlier step. Remove that connection to publish.';
/** D-10 copy: the advancer fails a run (without retry) that would revisit a step. */
export const LOOP_DETECTED_MESSAGE = 'Loop detected in flow definition';

export function nodeById<N extends GraphNode>(graph: FlowGraph<N>, id: string): N | undefined {
  return graph.nodes.find((node) => node.id === id);
}

/** The trigger node, or undefined when there is none (drafts only). */
export function triggerNodeOf<N extends GraphNode>(graph: FlowGraph<N>): N | undefined {
  return graph.nodes.find((node) => node.type === 'trigger');
}

export function outgoingEdges<E extends GraphEdge>(
  graph: FlowGraph<GraphNode, E>,
  nodeId: string,
): E[] {
  return graph.edges.filter((edge) => edge.from === nodeId);
}

export function incomingEdges<E extends GraphEdge>(
  graph: FlowGraph<GraphNode, E>,
  nodeId: string,
): E[] {
  return graph.edges.filter((edge) => edge.to === nodeId);
}

export type NextNode<N extends GraphNode = GraphNode, E extends GraphEdge = GraphEdge> =
  /** Continue at `node` through `edge`. */
  | { readonly kind: 'node'; readonly node: N; readonly edge: E }
  /** No connection from that port: the run ends here (the advancer picks the final status). */
  | { readonly kind: 'end' }
  /** D-10: the next node already completed in this run; fail the run with LOOP_DETECTED_MESSAGE. */
  | { readonly kind: 'loop'; readonly node: N; readonly edge: E };

export interface NextNodeOptions {
  /** IDs of nodes that already completed in this run (D-10 runtime guard). */
  readonly completed?: Iterable<string>;
}

/**
 * The node a run moves to after `nodeId` leaves through `port` (SPEC §3.4 `moveOn`).
 * Throws `ValidationFailed` when the node is unknown, the port does not belong to its type, or
 * the edge points at a missing node: those mean a corrupt snapshot, not a run outcome.
 */
export function nextNode<N extends GraphNode, E extends GraphEdge>(
  graph: FlowGraph<N, E>,
  nodeId: string,
  port: EdgePort,
  options: NextNodeOptions = {},
): NextNode<N, E> {
  const node = nodeById(graph, nodeId);
  if (!node) throw new ValidationFailed(`Step ${nodeId} is not in this flow definition.`);
  if (!isPortOf(node.type, port)) {
    throw new ValidationFailed(`A ${node.type} step has no ${port} output.`);
  }
  const edge = graph.edges.find((e) => e.from === nodeId && e.port === port);
  if (!edge) return { kind: 'end' };
  const target = nodeById(graph, edge.to);
  if (!target) throw new ValidationFailed(`Connection ${edge.id} points to a missing step.`);
  const completed = new Set(options.completed ?? []);
  if (target.id === nodeId || completed.has(target.id)) return { kind: 'loop', node: target, edge };
  return { kind: 'node', node: target, edge };
}

/** IDs of nodes reachable from `startId` (inclusive), following edges forwards. */
export function reachableFrom(graph: FlowGraph, startId: string): Set<string> {
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id) || !nodeById(graph, id)) continue;
    seen.add(id);
    for (const edge of outgoingEdges(graph, id)) stack.push(edge.to);
  }
  return seen;
}

/** IDs of nodes reachable from the trigger (empty when there is no trigger). */
export function reachableNodeIds(graph: FlowGraph): Set<string> {
  const trigger = triggerNodeOf(graph);
  return trigger ? reachableFrom(graph, trigger.id) : new Set();
}

/** FR-64 warning: nodes the trigger cannot reach, in definition order. */
export function unreachableNodes<N extends GraphNode>(graph: FlowGraph<N>): N[] {
  const reachable = reachableNodeIds(graph);
  return graph.nodes.filter((node) => !reachable.has(node.id));
}

/**
 * IDs of nodes with a path to `nodeId` (its ancestors, excluding itself): the steps that can
 * run before it. Used for the condition "reads an upstream step" rule (FR-64).
 */
export function upstreamNodeIds(graph: FlowGraph, nodeId: string): Set<string> {
  const seen = new Set<string>();
  const stack = incomingEdges(graph, nodeId).map((edge) => edge.from);
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const edge of incomingEdges(graph, id)) stack.push(edge.from);
  }
  seen.delete(nodeId);
  return seen;
}

export interface GraphCycle<E extends GraphEdge = GraphEdge> {
  /** Node IDs around the cycle; the first and last are the same node. */
  readonly nodeIds: readonly string[];
  /** The edge that closes the cycle (the one to remove). */
  readonly edge: E;
}

/**
 * D-10: finds a cycle anywhere in the graph (reachable or not), or returns null. Depth-first
 * from the trigger first, then from every other node in definition order, so the reported
 * closing edge is the one that "loops back to an earlier step".
 */
export function findCycle<E extends GraphEdge>(
  graph: FlowGraph<GraphNode, E>,
): GraphCycle<E> | null {
  const state = new Map<string, 'active' | 'done'>();
  // Indexed once so the walk stays linear in nodes and edges (5,000-step chains, D-10).
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  const outgoing = new Map<string, E[]>();
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.from);
    if (list) list.push(edge);
    else outgoing.set(edge.from, [edge]);
  }
  const trigger = triggerNodeOf(graph);
  const order = trigger
    ? [trigger.id, ...graph.nodes.filter((n) => n.id !== trigger.id).map((n) => n.id)]
    : graph.nodes.map((n) => n.id);
  for (const start of order) {
    if (state.has(start)) continue;
    // Iterative DFS keeping the current path so the cycle can be reported.
    const path: string[] = [];
    const frames: { id: string; edges: E[]; next: number }[] = [];
    const enter = (id: string) => {
      state.set(id, 'active');
      path.push(id);
      frames.push({ id, edges: outgoing.get(id) ?? [], next: 0 });
    };
    enter(start);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1] as (typeof frames)[number];
      const edge = frame.edges[frame.next];
      if (!edge) {
        state.set(frame.id, 'done');
        frames.pop();
        path.pop();
        continue;
      }
      frame.next += 1;
      if (!nodeIds.has(edge.to)) continue;
      const seen = state.get(edge.to);
      if (seen === 'active') {
        const from = path.indexOf(edge.to);
        return { nodeIds: [...path.slice(from), edge.to], edge };
      }
      if (seen === undefined) enter(edge.to);
    }
  }
  return null;
}

export const hasCycle = (graph: FlowGraph): boolean => findCycle(graph) !== null;
