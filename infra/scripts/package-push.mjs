#!/usr/bin/env node
// Publishes a Weir package from this machine to npm (D-342, D-349):
//   npm run package-push            @weirlabs/sdk (the default)
//   npm run package-push -- sdk     the same
//   npm run package-push -- cli     @weirlabs/cli, the `weir` command
//
// The repository is private, so npm cannot trust a GitHub workflow; the owner publishes by hand
// instead, signed in on this machine with `npm login` (an owner of the npm organisation `weirlabs`).
// Run it in a real terminal: npm asks for two-factor approval in the browser and waits for it.
// Not on JSR (D-342); Deno users install `npm:@weirlabs/sdk`.
//
// Steps: check the version, licence and sign-in; refuse a version npm already has; typecheck, test
// and build the package; `pnpm pack` (which applies publishConfig, so the tarball points at dist
// and `workspace:^` becomes a caret range); publish that tarball to npm; tag `<package>-v<version>`
// locally (`sdk-v0.2.0`, `cli-v0.1.0`). The CLI depends on the SDK with a caret range, so publish
// the SDK first when the CLI needs a new SDK version.
//
// Flags:
//   --dry-run      do everything except publish and tag (npm runs its own dry run)
//   --allow-dirty  publish even when the package folder has uncommitted changes
//
// A published version can never be reused, and npm allows unpublishing only for 72 hours.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pnpmCommand } from './pnpm-command.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The packages this script publishes: the folder under packages/ and the npm name. */
const PACKAGES = {
  sdk: { dir: 'sdk', name: '@weirlabs/sdk' },
  cli: { dir: 'cli', name: '@weirlabs/cli' },
};

const args = process.argv.slice(2);
const target = args.find((arg) => !arg.startsWith('--')) ?? 'sdk';
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const dryRun = flags.has('--dry-run');
const allowDirty = flags.has('--allow-dirty');
for (const flag of flags) {
  if (!['--dry-run', '--allow-dirty'].includes(flag)) fail(`Unknown flag ${flag}.`);
}
if (!Object.hasOwn(PACKAGES, target)) {
  fail(`Unknown package ${target}. Use one of: ${Object.keys(PACKAGES).join(', ')}.`);
}
const TARGET = PACKAGES[target];
const PKG = join(ROOT, 'packages', TARGET.dir);

function log(line) {
  process.stdout.write(`${line}\n`);
}

function fail(message) {
  process.stderr.write(`\npackage-push: ${message}\n`);
  process.exit(1);
}

function step(title) {
  log(`\n> ${title}`);
}

/** Runs a command with no shell, output shown; returns stdout when `capture` is set. */
function run(command, args, { cwd = PKG, capture = false, allowFail = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    // npm and npx are .cmd shims on Windows, which Node starts only through a shell.
    shell: process.platform === 'win32' && /^(npm|npx)$/.test(command),
  });
  if (result.status !== 0 && !allowFail) {
    if (capture) process.stderr.write(result.stderr ?? '');
    fail(`${command} ${args.join(' ')} failed.`);
  }
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

function pnpm(args, options) {
  const found = pnpmCommand();
  if (found) return run(found.command, [...found.prefix, ...args], options);
  const pinned = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).packageManager;
  return run('npx', ['-y', pinned, ...args], options);
}

step('Checking the package');
const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'));
const { name, version } = pkg;
if (name !== TARGET.name) fail(`Unexpected package name ${name}.`);
if (pkg.license !== 'MIT' || !existsSync(join(PKG, 'LICENSE'))) {
  fail('package.json must say "MIT", with a LICENSE file (D-357).');
}
if (pkg.publishConfig?.access !== 'public') fail('publishConfig.access must be "public".');
if (!readFileSync(join(PKG, 'CHANGELOG.md'), 'utf8').includes(`## ${version}`)) {
  fail(`CHANGELOG.md has no "## ${version}" section.`);
}
log(`${name}@${version}${dryRun ? ' (dry run)' : ''}`);

const status = run('git', ['status', '--porcelain', '--', '.'], { capture: true }).out;
if (status && !allowDirty) {
  fail(
    `packages/${TARGET.dir} has uncommitted changes. Commit them, or pass --allow-dirty.\n${status}`,
  );
}

step('Checking npm');
const who = run('npm', ['whoami'], { capture: true, allowFail: true });
if (!who.ok) fail('Not signed in to npm. Run `npm login`, then try again.');
log(`Signed in to npm as ${who.out}.`);
const existing = run('npm', ['view', `${name}@${version}`, 'version'], {
  capture: true,
  allowFail: true,
});
if (existing.ok && existing.out === version) {
  fail(`${name}@${version} is already on npm. Raise the version in package.json.`);
}

step('Typecheck, test and build');
pnpm(['run', 'typecheck']);
pnpm(['run', 'test']);
pnpm(['run', 'build']);

step('Packing');
const out = mkdtempSync(join(tmpdir(), `weirlabs-${target}-`));
pnpm(['pack', '--pack-destination', out]);
const tarball = readdirSync(out).find((file) => file.endsWith('.tgz'));
if (!tarball) fail('pnpm pack produced no tarball.');
const tarballPath = join(out, tarball);
log(tarballPath);

step(dryRun ? 'npm publish (dry run)' : 'Publishing to npm');
run('npm', ['publish', tarballPath, '--access', 'public', ...(dryRun ? ['--dry-run'] : [])]);

if (dryRun) {
  log(`\nDry run complete: ${name}@${version} is ready to publish.`);
} else {
  run('git', ['tag', `${target}-v${version}`], { cwd: ROOT, allowFail: true });
  log(`\nPublished ${name}@${version}. Tagged ${target}-v${version} locally;`);
  log(`push the tag when you push the commit: git push origin ${target}-v${version}`);
}
