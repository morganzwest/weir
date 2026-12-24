// The hash the lock file records (D-348): SHA-256 of the RFC 8785 (JCS) canonical JSON of a
// definition with canvas positions left out, so the same flow hashes the same whether it came
// from the canvas or from code.

import { createHash } from 'node:crypto';

/** RFC 8785 canonical JSON: sorted keys, no whitespace, ECMAScript number and string forms. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS cannot encode a non-finite number.');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && typeof v !== 'function')
      // JCS sorts by UTF-16 code units, which is what plain string comparison does.
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  throw new TypeError(`JCS cannot encode ${typeof value}.`);
}

/** A definition without what only the canvas cares about (node positions). */
function normaliseDefinition(definition: Record<string, unknown>): Record<string, unknown> {
  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  return {
    ...definition,
    nodes: nodes.map((node) => {
      const { x: _x, y: _y, ...rest } = node as Record<string, unknown>;
      return rest;
    }),
  };
}

export function definitionHash(definition: Record<string, unknown>): string {
  const digest = createHash('sha256')
    .update(canonicalJson(normaliseDefinition(definition)))
    .digest('hex');
  return `sha256:${digest}`;
}
