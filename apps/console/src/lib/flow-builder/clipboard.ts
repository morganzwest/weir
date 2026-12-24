// The builder clipboard (T5.2, FR-62, D-157): copied steps and the connections between them, kept
// in memory and written to the system clipboard as JSON with a Weir marker, so steps can be
// pasted into another flow or browser tab. Pasting re-IDs them (state.ts `paste`).

import { type FlowDraft, flowDraftNodeSchema, flowEdgeSchema } from '@weir/schemas';
import { z } from 'zod';
import type { BuilderNode } from './registry';

const CLIP_MARKER = 'weir.flow-steps';

export interface BuilderClip {
  marker: typeof CLIP_MARKER;
  version: 1;
  nodes: BuilderNode[];
  edges: FlowDraft['edges'];
}

const clipSchema = z.object({
  marker: z.literal(CLIP_MARKER),
  version: z.literal(1),
  nodes: z.array(flowDraftNodeSchema).min(1),
  edges: z.array(flowEdgeSchema),
});

/** The steps with these IDs (never the trigger) and the connections between them; null if none. */
export function clipOf(draft: FlowDraft, ids: readonly string[]): BuilderClip | null {
  const nodes = draft.nodes.filter((n) => ids.includes(n.id) && n.type !== 'trigger');
  if (nodes.length === 0) return null;
  const inside = new Set(nodes.map((n) => n.id));
  const edges = draft.edges.filter((e) => inside.has(e.from) && inside.has(e.to));
  return { marker: CLIP_MARKER, version: 1, nodes: structuredClone(nodes), edges: [...edges] };
}

export const clipText = (clip: BuilderClip): string => JSON.stringify(clip);

/** A clip from system clipboard text, or null when the text is not copied Weir steps. */
export function parseClip(text: string): BuilderClip | null {
  if (!text.includes(CLIP_MARKER)) return null;
  try {
    const parsed = clipSchema.safeParse(JSON.parse(text));
    return parsed.success ? (parsed.data as BuilderClip) : null;
  } catch {
    return null;
  }
}
