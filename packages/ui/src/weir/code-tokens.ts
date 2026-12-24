// A small TypeScript tokenizer for read-only code views (D-186): comments, strings, keywords,
// numbers and the SDK's calls, which is all the flow builder's Code view needs. It never builds
// HTML; the view renders tokens as React text.

import { type JsonToken, tokenizeJson } from './json-tokens';

export type CodeTokenKind =
  | 'comment'
  | 'string'
  | 'keyword'
  | 'number'
  | 'literal'
  | 'key'
  | 'call'
  | 'plain';

export type CodeToken = { readonly kind: CodeTokenKind; readonly text: string };

const TS_TOKEN = new RegExp(
  [
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.source,
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)/.source,
    /\b(import|from|export|default|const|let|await|async|if|else|return|new|typeof|as)\b/.source,
    /\b(true|false|null|undefined)\b/.source,
    /\b(\d+(?:\.\d+)?)\b/.source,
    // The SDK's calls, as in the prototype: step.agent(…), flow(…), contract(…).
    /\b(step|flow|contract|event|webhook|cron)\b(?=\s*[.(])/.source,
  ].join('|'),
  'g',
);

function push(tokens: CodeToken[], kind: CodeTokenKind, text: string): void {
  if (!text) return;
  const prev = tokens.at(-1);
  if (kind === 'plain' && prev?.kind === 'plain') {
    tokens[tokens.length - 1] = { kind, text: prev.text + text };
  } else {
    tokens.push({ kind, text });
  }
}

/** Splits TypeScript source into coloured tokens; every character is kept. */
export function tokenizeTypeScript(source: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let last = 0;
  for (const match of source.matchAll(TS_TOKEN)) {
    const [whole, comment, str, keyword, literal, num, call] = match;
    push(tokens, 'plain', source.slice(last, match.index));
    if (comment !== undefined) push(tokens, 'comment', comment);
    else if (str !== undefined) push(tokens, 'string', str);
    else if (keyword !== undefined) push(tokens, 'keyword', keyword);
    else if (literal !== undefined) push(tokens, 'literal', literal);
    else if (num !== undefined) push(tokens, 'number', num);
    else if (call !== undefined) push(tokens, 'call', call);
    last = match.index + whole.length;
  }
  push(tokens, 'plain', source.slice(last));
  return tokens;
}

/** Pretty-printed JSON as code tokens (keys, strings, numbers, literals). */
export function tokenizeJsonCode(value: unknown): CodeToken[] {
  return tokenizeJson(value).map((t: JsonToken) => ({ kind: t.kind, text: t.text }));
}

/** Tokens split into lines; a token that spans lines is cut at each line break. */
export function tokenLines(tokens: readonly CodeToken[]): CodeToken[][] {
  const lines: CodeToken[][] = [[]];
  for (const token of tokens) {
    const parts = token.text.split('\n');
    parts.forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) (lines.at(-1) as CodeToken[]).push({ kind: token.kind, text: part });
    });
  }
  return lines;
}
