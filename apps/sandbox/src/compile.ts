// TypeScript to JavaScript with esbuild `transform` only (SPEC §7.5, CONVENTIONS §1): no bundling,
// no file system, no plugins. The output is CommonJS so the isolate can run it as a plain script
// inside a function that supplies `module` and `exports`; an `import` becomes `require(...)`,
// which does not exist in the isolate and fails as soon as the module runs.

import { transform } from 'esbuild';

/** File name used in compile errors and stack traces. */
export const STEP_FILENAME = 'step.ts';

export type CompileResult = { ok: true; code: string } | { ok: false; message: string };

type EsbuildMessage = {
  text: string;
  location: { line: number; column: number } | null;
};

const isEsbuildFailure = (error: unknown): error is { errors: EsbuildMessage[] } =>
  typeof error === 'object' &&
  error !== null &&
  Array.isArray((error as { errors?: unknown }).errors);

/** Compiles code step source. Syntax and type-syntax errors come back as a readable message. */
export async function compileStep(source: string): Promise<CompileResult> {
  try {
    const result = await transform(source, {
      loader: 'ts',
      format: 'cjs',
      target: 'es2022',
      sourcefile: STEP_FILENAME,
      logLevel: 'silent',
      // Keeps line numbers in runtime stack traces close to the source.
      minify: false,
    });
    return { ok: true, code: result.code };
  } catch (error) {
    if (!isEsbuildFailure(error) || error.errors.length === 0) throw error;
    const [first] = error.errors;
    const where = first?.location
      ? `${STEP_FILENAME}:${first.location.line}:${first.location.column + 1}: `
      : '';
    const more = error.errors.length > 1 ? ` (and ${error.errors.length - 1} more)` : '';
    return { ok: false, message: `${where}${first?.text ?? 'Could not compile'}${more}` };
  }
}
