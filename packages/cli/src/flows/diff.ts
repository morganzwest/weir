// What push would change, step by step (D-348): steps added, removed and changed (by step ID,
// field by field), trigger and settings changes, and connections.

import { canonicalJson } from './hash';

export type ChangeKind = 'added' | 'removed' | 'changed';

export interface Change {
  kind: ChangeKind;
  /** `n2 Classify severity`, `trigger` or `settings`. */
  target: string;
  detail: string;
}

interface Node {
  id: string;
  type: string;
  name: string;
  cfg: Record<string, unknown>;
}
interface Edge {
  from: string;
  to: string;
  port: string;
}
interface Def {
  trigger?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  nodes?: Node[];
  edges?: Edge[];
}

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

const show = (value: unknown): string => {
  if (typeof value === 'string') return value.length > 40 ? `${value.slice(0, 37)}…` : value;
  const text = canonicalJson(value ?? null);
  return text.length > 40 ? `${text.slice(0, 37)}…` : text;
};

function fieldChanges(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys
    .filter((k) => !same(before[k], after[k]))
    .map((k) =>
      k in before && k in after
        ? typeof after[k] === 'string' && String(after[k]).length > 40
          ? `${k} changed`
          : `${k} ${show(before[k])} → ${show(after[k])}`
        : k in after
          ? `${k} added`
          : `${k} removed`,
    );
}

const outgoing = (edges: readonly Edge[], id: string) =>
  edges
    .filter((e) => e.from === id)
    .map((e) => `${e.port}→${e.to}`)
    .sort()
    .join(', ');

/** Changes from `before` (the workspace) to `after` (the repository). */
export function diffDefinitions(beforeRaw: unknown, afterRaw: unknown): Change[] {
  const before = (beforeRaw ?? {}) as Def;
  const after = (afterRaw ?? {}) as Def;
  const changes: Change[] = [];
  if (!same(before.trigger, after.trigger)) {
    changes.push({
      kind: 'changed',
      target: 'trigger',
      detail: fieldChanges(before.trigger ?? {}, after.trigger ?? {}).join('; '),
    });
  }
  if (!same(before.settings, after.settings)) {
    changes.push({
      kind: 'changed',
      target: 'settings',
      detail: fieldChanges(before.settings ?? {}, after.settings ?? {}).join('; '),
    });
  }
  const oldNodes = new Map((before.nodes ?? []).map((n) => [n.id, n]));
  const newNodes = new Map((after.nodes ?? []).map((n) => [n.id, n]));
  const oldEdges = before.edges ?? [];
  const newEdges = after.edges ?? [];
  for (const [id, node] of newNodes) {
    const old = oldNodes.get(id);
    const label = `${id} ${node.name}`;
    if (!old) {
      changes.push({ kind: 'added', target: label, detail: node.type });
      continue;
    }
    const details: string[] = [];
    if (old.name !== node.name) details.push(`renamed from "${old.name}"`);
    if (old.type !== node.type) details.push(`type ${old.type} → ${node.type}`);
    details.push(...fieldChanges(old.cfg ?? {}, node.cfg ?? {}));
    const wasOut = outgoing(oldEdges, id);
    const nowOut = outgoing(newEdges, id);
    if (wasOut !== nowOut) details.push(`connections ${wasOut || 'none'} → ${nowOut || 'none'}`);
    if (details.length > 0)
      changes.push({ kind: 'changed', target: label, detail: details.join('; ') });
  }
  for (const [id, node] of oldNodes) {
    if (!newNodes.has(id))
      changes.push({ kind: 'removed', target: `${id} ${node.name}`, detail: node.type });
  }
  return changes;
}

export const CHANGE_MARK: Readonly<Record<ChangeKind, string>> = {
  added: '+',
  removed: '-',
  changed: '~',
};
