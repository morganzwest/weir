// The builder's live traffic overlay (T5.7, prototype build-pages §3.4, D-152 follow-up): per-step
// badges over the last hour of the flow's runs (test runs included) and the connections running
// runs are crossing. Pure functions over getFlowActivity()'s figures.

import type { FlowDraft } from '@weir/schemas';

export interface NodeTraffic {
  executions: number;
  failed: number;
  here: number;
}

export interface TrafficBadge {
  label: string;
  tone: 'info' | 'danger' | 'secondary';
  title: string;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** `{n} executions in the last hour[, {f} failed][, {l} here now]`. */
export function trafficTitle({ executions, failed, here }: NodeTraffic): string {
  return `${count(executions, 'execution', 'executions')} in the last hour${failed > 0 ? `, ${failed} failed` : ''}${here > 0 ? `, ${here} here now` : ''}`;
}

/**
 * The badge on a step: `{n} live` (info) while runs are at it, else the execution count (danger
 * when any failed, else secondary); none at zero.
 */
export function trafficBadge(traffic: NodeTraffic | undefined): TrafficBadge | null {
  if (!traffic || (traffic.executions === 0 && traffic.here === 0)) return null;
  const title = trafficTitle(traffic);
  if (traffic.here > 0) return { label: `${traffic.here} live`, tone: 'info', title };
  return {
    label: String(traffic.executions),
    tone: traffic.failed > 0 ? 'danger' : 'secondary',
    title,
  };
}

/** IDs of the draft's connections a running run is crossing (from null: the trigger). */
export function hotEdgeIds(
  draft: Pick<FlowDraft, 'nodes' | 'edges'>,
  hot: readonly { from: string | null; to: string }[],
): Set<string> {
  const trigger = draft.nodes.find((n) => n.type === 'trigger')?.id;
  const ids = new Set<string>();
  for (const { from, to } of hot) {
    const source = from ?? trigger;
    for (const edge of draft.edges) {
      if (edge.from === source && edge.to === to) ids.add(edge.id);
    }
  }
  return ids;
}
