import { describe, expect, it } from 'vitest';
import { ValidationFailed } from './errors';
import {
  type EdgePort,
  type FlowGraph,
  findCycle,
  hasCycle,
  isPortOf,
  NODE_PORTS,
  NODE_TYPES,
  type NodeType,
  nextNode,
  reachableFrom,
  reachableNodeIds,
  triggerNodeOf,
  unreachableNodes,
  upstreamNodeIds,
} from './flow-graph';

const n = (id: string, type: NodeType) => ({ id, type });
const e = (from: string, to: string, port: EdgePort = 'out') => ({
  id: `${from}-${to}-${port}`,
  from,
  to,
  port,
});

/** The seeded f_checkin graph (build-pages §5). */
const checkin: FlowGraph = {
  nodes: [
    n('n1', 'trigger'),
    n('n2', 'record'),
    n('n3', 'code'),
    n('n4', 'agent'),
    n('n5', 'condition'),
    n('n6', 'approval'),
    n('n7', 'record'),
    n('n8', 'emit'),
    n('n9', 'emit'),
  ],
  edges: [
    e('n1', 'n2'),
    e('n2', 'n3'),
    e('n3', 'n4'),
    e('n4', 'n5'),
    e('n5', 'n7', 'true'),
    e('n5', 'n6', 'false'),
    e('n6', 'n7', 'approved'),
    e('n6', 'n9', 'rejected'),
    e('n7', 'n8'),
  ],
};

describe('NODE_PORTS (FR-61)', () => {
  it('gives every node type its ports', () => {
    expect(Object.keys(NODE_PORTS).sort()).toEqual([...NODE_TYPES].sort());
    expect(NODE_PORTS.condition).toEqual(['true', 'false']);
    expect(NODE_PORTS.approval).toEqual(['approved', 'rejected']);
    for (const type of NODE_TYPES.filter((t) => t !== 'condition' && t !== 'approval')) {
      expect(NODE_PORTS[type]).toEqual(['out']);
    }
  });

  it('checks a port against a type', () => {
    expect(isPortOf('condition', 'true')).toBe(true);
    expect(isPortOf('condition', 'out')).toBe(false);
    expect(isPortOf('emit', 'approved')).toBe(false);
  });
});

describe('nextNode', () => {
  it('follows out ports', () => {
    const next = nextNode(checkin, 'n1', 'out');
    expect(next.kind === 'node' && next.node.id).toBe('n2');
    expect(next.kind === 'node' && next.edge.id).toBe('n1-n2-out');
  });

  it('follows condition ports', () => {
    const yes = nextNode(checkin, 'n5', 'true');
    const no = nextNode(checkin, 'n5', 'false');
    expect(yes.kind === 'node' && yes.node.id).toBe('n7');
    expect(no.kind === 'node' && no.node.id).toBe('n6');
  });

  it('follows approval ports', () => {
    const approved = nextNode(checkin, 'n6', 'approved');
    const rejected = nextNode(checkin, 'n6', 'rejected');
    expect(approved.kind === 'node' && approved.node.id).toBe('n7');
    expect(rejected.kind === 'node' && rejected.node.id).toBe('n9');
  });

  it('ends the run when a port has no connection', () => {
    expect(nextNode(checkin, 'n8', 'out')).toEqual({ kind: 'end' });
    expect(nextNode(checkin, 'n9', 'out')).toEqual({ kind: 'end' });
    const noRejected: FlowGraph = {
      ...checkin,
      edges: checkin.edges.filter((x) => x.port !== 'rejected'),
    };
    expect(nextNode(noRejected, 'n6', 'rejected')).toEqual({ kind: 'end' });
  });

  it('reports a loop when the next node already completed (D-10)', () => {
    const looped: FlowGraph = { ...checkin, edges: [...checkin.edges, e('n8', 'n2')] };
    const next = nextNode(looped, 'n8', 'out', {
      completed: ['n1', 'n2', 'n3', 'n4', 'n5', 'n7', 'n8'],
    });
    expect(next.kind).toBe('loop');
    expect(next.kind === 'loop' && next.node.id).toBe('n2');
  });

  it('does not report a loop for a node reached a second way that has not run', () => {
    const next = nextNode(checkin, 'n6', 'approved', {
      completed: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'],
    });
    expect(next.kind).toBe('node');
  });

  it('reports a self-connection as a loop', () => {
    const self: FlowGraph = {
      nodes: [n('t', 'trigger'), n('a', 'code')],
      edges: [e('t', 'a'), e('a', 'a')],
    };
    expect(nextNode(self, 'a', 'out').kind).toBe('loop');
  });

  it('throws for an unknown node, a wrong port or a dangling edge', () => {
    expect(() => nextNode(checkin, 'n99', 'out')).toThrow(ValidationFailed);
    expect(() => nextNode(checkin, 'n5', 'out')).toThrow('A condition step has no out output.');
    expect(() => nextNode(checkin, 'n2', 'approved')).toThrow(ValidationFailed);
    const dangling: FlowGraph = { nodes: [n('t', 'trigger')], edges: [e('t', 'gone')] };
    expect(() => nextNode(dangling, 't', 'out')).toThrow(
      'Connection t-gone-out points to a missing step.',
    );
  });
});

describe('reachability', () => {
  it('finds the trigger and every reachable node', () => {
    expect(triggerNodeOf(checkin)?.id).toBe('n1');
    expect([...reachableNodeIds(checkin)].sort()).toEqual(checkin.nodes.map((x) => x.id).sort());
    expect(unreachableNodes(checkin)).toEqual([]);
  });

  it('lists nodes the trigger cannot reach (FR-64 warning)', () => {
    const graph: FlowGraph = {
      nodes: [...checkin.nodes, n('n10', 'http'), n('n11', 'emit')],
      edges: [...checkin.edges, e('n10', 'n11')],
    };
    expect(unreachableNodes(graph).map((x) => x.id)).toEqual(['n10', 'n11']);
  });

  it('reaches nothing without a trigger', () => {
    const graph: FlowGraph = { nodes: [n('a', 'code')], edges: [] };
    expect(reachableNodeIds(graph).size).toBe(0);
    expect(unreachableNodes(graph)).toHaveLength(1);
  });

  it('reaches from any node and ignores dangling edges', () => {
    expect([...reachableFrom(checkin, 'n6')].sort()).toEqual(['n6', 'n7', 'n8', 'n9']);
    expect([...reachableFrom({ nodes: [n('a', 'trigger')], edges: [e('a', 'x')] }, 'a')]).toEqual([
      'a',
    ]);
  });
});

describe('upstreamNodeIds', () => {
  it('lists every step that can run before a node', () => {
    expect([...upstreamNodeIds(checkin, 'n5')].sort()).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect([...upstreamNodeIds(checkin, 'n7')].sort()).toEqual([
      'n1',
      'n2',
      'n3',
      'n4',
      'n5',
      'n6',
    ]);
    expect(upstreamNodeIds(checkin, 'n1').size).toBe(0);
  });

  it('does not list a downstream or sibling step', () => {
    const upstream = upstreamNodeIds(checkin, 'n6');
    expect(upstream.has('n7')).toBe(false);
    expect(upstream.has('n9')).toBe(false);
  });
});

describe('findCycle (D-10)', () => {
  it('finds no cycle in a branching graph that merges', () => {
    expect(findCycle(checkin)).toBeNull();
    expect(hasCycle(checkin)).toBe(false);
  });

  it('finds a loop back to an earlier step and the closing edge', () => {
    const graph: FlowGraph = { ...checkin, edges: [...checkin.edges, e('n7', 'n3')] };
    const cycle = findCycle(graph);
    expect(cycle?.nodeIds).toEqual(['n3', 'n4', 'n5', 'n7', 'n3']);
    expect(cycle?.edge.id).toBe('n7-n3-out');
  });

  it('finds a self-connection', () => {
    const graph: FlowGraph = {
      nodes: [n('t', 'trigger'), n('a', 'code')],
      edges: [e('t', 'a'), e('a', 'a')],
    };
    expect(findCycle(graph)?.nodeIds).toEqual(['a', 'a']);
  });

  it('finds a cycle among unreachable steps', () => {
    const graph: FlowGraph = {
      nodes: [n('t', 'trigger'), n('a', 'code'), n('b', 'code')],
      edges: [e('a', 'b'), e('b', 'a')],
    };
    expect(findCycle(graph)?.edge.id).toBe('b-a-out');
  });

  it('handles long chains without recursion', () => {
    const count = 5000;
    const nodes = [
      n('t', 'trigger'),
      ...Array.from({ length: count }, (_, i) => n(`s${i}`, 'code')),
    ];
    const edges = [
      e('t', 's0'),
      ...Array.from({ length: count - 1 }, (_, i) => e(`s${i}`, `s${i + 1}`)),
    ];
    expect(findCycle({ nodes, edges })).toBeNull();
    expect(findCycle({ nodes, edges: [...edges, e(`s${count - 1}`, 's0')] })?.nodeIds).toHaveLength(
      count + 1,
    );
  });
});
