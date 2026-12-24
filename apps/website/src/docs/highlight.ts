// A small highlighter in the design's colours: keywords lime, strings sand, comments grey and
// JSON keys blue. It covers TypeScript and JavaScript, JSON, shell and HTTP; anything else is plain.

type TokenKind = 'k' | 's' | 'c' | 'p';

export interface Token {
  readonly text: string;
  readonly kind?: TokenKind;
}

const TS_KEYWORDS = new Set(
  (
    'import export from const let var function return await async if else for of in new class ' +
    'extends type interface default throw try catch finally while switch case break continue ' +
    'typeof instanceof as satisfies true false null undefined void'
  ).split(' '),
);

const SHELL_KEYWORDS = new Set(
  'curl npm npx pnpm yarn node export echo cd git docker openssl'.split(' '),
);

type Lang = 'ts' | 'json' | 'shell' | 'http' | 'plain';

export function languageOf(name: string | undefined): Lang {
  switch ((name ?? '').toLowerCase()) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'typescript':
    case 'javascript':
    case 'mjs':
      return 'ts';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'bash':
    case 'sh':
    case 'shell':
    case 'console':
    case 'env':
    case 'dotenv':
      return 'shell';
    case 'http':
      return 'http';
    default:
      return 'plain';
  }
}

const RULES: Record<Exclude<Lang, 'plain'>, RegExp> = {
  ts: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b([A-Za-z_$][\w$]*)\b/g,
  json: /("(?:[^"\\\n]|\\.)*")(\s*:)?|\b(true|false|null)\b/g,
  shell: /(#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'[^'\n]*')|(^|\s)([a-z][\w-]*)(?=\s|$)/gm,
  http: /^([A-Z]+)(?=\s)|^([\w-]+)(?=:)|("(?:[^"\\\n]|\\.)*")/gm,
};

export function highlight(code: string, lang: string | undefined): Token[] {
  const kind = languageOf(lang);
  if (kind === 'plain') return [{ text: code }];
  const re = new RegExp(RULES[kind].source, RULES[kind].flags);
  const out: Token[] = [];
  let last = 0;
  const push = (text: string, k?: TokenKind) => {
    if (text) out.push(k ? { text, kind: k } : { text });
  };
  for (const m of code.matchAll(re)) {
    const at = m.index;
    if (kind === 'ts') {
      const [all, comment, str, word] = m;
      if (word !== undefined && !TS_KEYWORDS.has(word)) continue;
      push(code.slice(last, at));
      push(all, comment ? 'c' : str ? 's' : 'k');
    } else if (kind === 'json') {
      const [all, str, colon, lit] = m;
      push(code.slice(last, at));
      if (str !== undefined) {
        push(str, colon ? 'p' : 's');
        push(colon ?? '');
      } else push(lit ?? all, 'k');
    } else if (kind === 'shell') {
      const [all, comment, str, lead, word] = m;
      if (word !== undefined) {
        // Only a command at the start of a line, or after a pipe, counts as a keyword.
        const lineStart = code.lastIndexOf('\n', at) + 1;
        const before = code.slice(lineStart, at + (lead?.length ?? 0)).trim();
        if (!SHELL_KEYWORDS.has(word) || (before !== '' && !before.endsWith('|'))) continue;
        push(code.slice(last, at));
        push(lead ?? '');
        push(word, 'k');
      } else {
        push(code.slice(last, at));
        push(all, comment ? 'c' : str ? 's' : undefined);
      }
    } else {
      const [all, verb, header, str] = m;
      push(code.slice(last, at));
      push(all, verb ? 'k' : header ? 'p' : str ? 's' : undefined);
    }
    last = at + m[0].length;
  }
  push(code.slice(last));
  return out;
}
