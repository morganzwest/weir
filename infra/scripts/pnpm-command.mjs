// How to start pnpm without a shell (Phase 4 review of infra/scripts/gate.mjs).
//
// On Windows `pnpm` is a .cmd shim, which Node starts only through cmd.exe, and cmd.exe does not
// honour the "..." and \" quoting a Node caller can give it: an argument such as `-g "journey 2"`
// arrives split or with stray quotes. So the runner starts pnpm's own entry directly, shell: false,
// and every argument reaches pnpm exactly as given:
//
//   1. under `pnpm <script>`, npm_execpath names pnpm: a JS entry (pnpm.cjs, corepack's pnpm.js)
//      runs with this Node, a native binary (pnpm.exe, pnpm-native.exe) runs as it is;
//   2. otherwise, outside Windows, `pnpm` from PATH (no shim problem there);
//   3. otherwise, on Windows, pnpm.exe on PATH, or the JS entry the pnpm.cmd shim would run
//      (corepack's or a global pnpm install next to it).

import { existsSync } from 'node:fs';
import { extname, win32 } from 'node:path';

const JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

/** `{ command, prefix }`: spawn `command` with `[...prefix, ...args]` and `shell: false`. */
function entry(path, nodePath) {
  return JS_EXTENSIONS.has(extname(path).toLowerCase())
    ? { command: nodePath, prefix: [path] }
    : { command: path, prefix: [] };
}

/**
 * The command that runs pnpm with no shell, or null when pnpm cannot be found.
 * `options` are for tests: env, platform, the Node binary and a file check.
 */
export function pnpmCommand({
  env = process.env,
  platform = process.platform,
  nodePath = process.execPath,
  exists = existsSync,
} = {}) {
  const execPath = env.npm_execpath;
  if (execPath && /pnpm/i.test(win32.basename(execPath)) && exists(execPath)) {
    return entry(execPath, nodePath);
  }
  if (platform !== 'win32') return { command: 'pnpm', prefix: [] };
  const dirs = (env.PATH ?? env.Path ?? '').split(win32.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidates = [
      win32.join(dir, 'pnpm.exe'),
      win32.join(dir, 'node_modules', 'corepack', 'dist', 'pnpm.js'),
      win32.join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    ];
    const found = candidates.find((path) => exists(path));
    if (found) return entry(found, nodePath);
  }
  return null;
}
