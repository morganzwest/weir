import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import unitPreset from '../vitest/unit.mjs';

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

describe('@weir/config', () => {
  it('enables the strict compiler flags required by CONVENTIONS §3', () => {
    const base = readJson('../tsconfig/base.json') as { compilerOptions: Record<string, unknown> };
    expect(base.compilerOptions).toMatchObject({
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noImplicitOverride: true,
      verbatimModuleSyntax: true,
    });
  });

  it('keeps integration tests out of the unit test run', () => {
    expect(unitPreset.test.exclude).toContain('**/*.int.test.{ts,tsx}');
  });
});
