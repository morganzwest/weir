import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from './test-helpers';

// Runs under plain Node, not Vitest's module runner, because the load hook is Node's.
describe('importTs', () => {
  it('imports TypeScript with import statements in a "type": "commonjs" package', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}\n');
    writeFileSync(join(dir, 'dep.ts'), 'export const word: string = "dep";\n');
    writeFileSync(
      join(dir, 'weir.config.ts'),
      'import { word } from "./dep.ts";\nconst n: number = 2;\nexport default { word, n };\n',
    );
    const helper = pathToFileURL(fileURLToPath(new URL('./import-ts.ts', import.meta.url))).href;
    const script = `const { importTs } = await import(${JSON.stringify(helper)});\nconst mod = await importTs(${JSON.stringify(join(dir, 'weir.config.ts'))});\nprocess.stdout.write(JSON.stringify(mod.default));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    expect(JSON.parse(out)).toEqual({ word: 'dep', n: 2 });
  });
});
