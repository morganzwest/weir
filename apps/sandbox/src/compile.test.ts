import { describe, expect, it } from 'vitest';
import { compileStep } from './compile';

describe('compileStep', () => {
  it('strips TypeScript types and emits CommonJS', async () => {
    const result = await compileStep(
      'type In = { event: { id: string } };\nexport default async ({ event }: In): Promise<string> => event.id;',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toContain('module.exports');
    expect(result.code).not.toContain(': In');
  });

  it('turns imports into require calls, which the isolate does not have', async () => {
    const result = await compileStep('import fs from "node:fs";\nexport default () => fs;');
    expect(result.ok && result.code).toContain('require("node:fs")');
  });

  it('reports the first syntax error with its position', async () => {
    const result = await compileStep('export default () => {\n  const x: = 1;\n};');
    expect(result).toEqual({ ok: false, message: 'step.ts:2:12: Unexpected "="' });
  });

  it('reports top-level await as a compile error', async () => {
    const result = await compileStep(
      'const a = await Promise.resolve(1);\nexport default () => a;',
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toMatch(/Top-level await/);
  });
});
