// node --test infra/scripts/tests/pnpm-command.test.mjs
// pnpm runs without a shell, so arguments with spaces, quotes and cmd.exe metacharacters reach it
// unchanged (Phase 4 review of infra/scripts/gate.mjs).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { win32 } from 'node:path';
import { test } from 'node:test';
import { pnpmCommand } from '../pnpm-command.mjs';

const NODE = '/usr/bin/node';
const only = (...paths) => {
  const set = new Set(paths);
  return (path) => set.has(path);
};

test('a JS npm_execpath runs with this Node', () => {
  const execPath = 'C:\\pnpm\\bin\\pnpm.cjs';
  const result = pnpmCommand({
    env: { npm_execpath: execPath },
    platform: 'win32',
    nodePath: NODE,
    exists: only(execPath),
  });
  assert.deepEqual(result, { command: NODE, prefix: [execPath] });
});

test('a native npm_execpath runs as it is', () => {
  const execPath = 'C:\\corepack\\pnpm\\12.18.0\\pnpm-native.exe';
  const result = pnpmCommand({
    env: { npm_execpath: execPath },
    platform: 'win32',
    nodePath: NODE,
    exists: only(execPath),
  });
  assert.deepEqual(result, { command: execPath, prefix: [] });
});

test('an npm or yarn npm_execpath is not taken for pnpm', () => {
  const execPath = '/usr/lib/node_modules/npm/bin/npm-cli.js';
  const result = pnpmCommand({
    env: { npm_execpath: execPath },
    platform: 'linux',
    exists: only(execPath),
  });
  assert.deepEqual(result, { command: 'pnpm', prefix: [] });
});

test('on Windows without npm_execpath, the entry the pnpm.cmd shim would run', () => {
  const corepack = win32.join('C:\\nvm4w\\nodejs', 'node_modules', 'corepack', 'dist', 'pnpm.js');
  const result = pnpmCommand({
    env: { Path: 'C:\\Windows;C:\\nvm4w\\nodejs' },
    platform: 'win32',
    nodePath: NODE,
    exists: only(corepack),
  });
  assert.deepEqual(result, { command: NODE, prefix: [corepack] });
  const exe = win32.join('C:\\tools', 'pnpm.exe');
  assert.deepEqual(
    pnpmCommand({ env: { PATH: 'C:\\tools' }, platform: 'win32', exists: only(exe) }),
    { command: exe, prefix: [] },
  );
  assert.equal(pnpmCommand({ env: { PATH: 'C:\\none' }, platform: 'win32', exists: only() }), null);
});

test('arguments reach pnpm exactly as given (no shell)', (t) => {
  const pnpm = pnpmCommand();
  if (!pnpm) {
    t.skip('pnpm is not installed here');
    return;
  }
  const args = ['-g', 'journey 2', 'a"b', 'x&y|z', '%PATH%', '^c'];
  const result = spawnSync(
    pnpm.command,
    [
      ...pnpm.prefix,
      'exec',
      'node',
      '-e',
      'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
      '--',
      ...args,
    ],
    { encoding: 'utf8', shell: false },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});
