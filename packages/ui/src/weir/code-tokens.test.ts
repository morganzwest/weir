import { describe, expect, it } from 'vitest';
import { tokenizeJsonCode, tokenizeTypeScript, tokenLines } from './code-tokens';

describe('tokenizeTypeScript', () => {
  it('colours comments, strings, keywords, numbers and SDK calls, keeping every character', () => {
    const source = [
      'import { flow } from "@weirlabs/sdk";',
      '// Guest reply · v1',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text with a template literal.
      'const x = step.agent("Compose", { topK: 3, ok: true, text: `a ${b}` });',
      '',
    ].join('\n');
    const tokens = tokenizeTypeScript(source);
    expect(tokens.map((t) => t.text).join('')).toBe(source);
    const of = (kind: string) => tokens.filter((t) => t.kind === kind).map((t) => t.text);
    expect(of('keyword')).toEqual(['import', 'from', 'const']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the template literal token.
    expect(of('string')).toEqual(['"@weirlabs/sdk"', '"Compose"', '`a ${b}`']);
    expect(of('comment')).toEqual(['// Guest reply · v1']);
    expect(of('number')).toEqual(['3']);
    expect(of('literal')).toEqual(['true']);
    expect(of('call')).toEqual(['step']);
  });

  it('splits tokens into lines, cutting multi-line strings', () => {
    const lines = tokenLines(tokenizeTypeScript('const a = `x\ny`;\n'));
    expect(lines).toHaveLength(3);
    expect(lines[0]?.at(-1)).toEqual({ kind: 'string', text: '`x' });
    expect(lines[1]?.[0]).toEqual({ kind: 'string', text: 'y`' });
    expect(lines[2]).toEqual([]);
  });

  it('tokenizes JSON for the Definition view', () => {
    const tokens = tokenizeJsonCode({ a: 1 });
    expect(tokens.filter((t) => t.kind === 'key').map((t) => t.text)).toEqual(['"a"']);
  });
});
