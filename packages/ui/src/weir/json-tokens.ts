/** A run of text in pretty-printed JSON, tagged for syntax colouring. */
export type JsonToken = {
  readonly kind: 'key' | 'string' | 'number' | 'literal' | 'plain';
  readonly text: string;
};

const TOKEN =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/**
 * Pretty-prints a value as JSON (2-space indent) and splits it into tokens: object keys, string
 * values, numbers and `true`/`false`/`null` literals, with punctuation and whitespace as `plain`.
 * Rendering tokens as React text (never as HTML) keeps payload content inert.
 */
export function tokenizeJson(value: unknown): JsonToken[] {
  const source = JSON.stringify(value, null, 2) ?? 'null';
  const tokens: JsonToken[] = [];
  let last = 0;
  const push = (kind: JsonToken['kind'], text: string) => {
    if (!text) return;
    const prev = tokens.at(-1);
    if (kind === 'plain' && prev?.kind === 'plain') {
      tokens[tokens.length - 1] = { kind, text: prev.text + text };
    } else {
      tokens.push({ kind, text });
    }
  };
  for (const match of source.matchAll(TOKEN)) {
    const [whole, str, colon, literal, num] = match;
    push('plain', source.slice(last, match.index));
    if (str !== undefined) {
      push(colon === undefined ? 'string' : 'key', str);
      if (colon !== undefined) push('plain', colon);
    } else if (literal !== undefined) {
      push('literal', literal);
    } else if (num !== undefined) {
      push('number', num);
    }
    last = match.index + whole.length;
  }
  push('plain', source.slice(last));
  return tokens;
}
