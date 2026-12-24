// Run IDs shown in a causation trace, so the panel refreshes when one of them is touched (D-105).

import type { TraceNode } from '@weir/core';

export function traceRunIds(nodes: readonly TraceNode[]): Set<string> {
  const ids = new Set<string>();
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop() as TraceNode;
    if (node.kind === 'run') ids.add(node.id);
    stack.push(...node.children);
  }
  return ids;
}
