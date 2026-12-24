import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Proves that the repo's real .dependency-cruiser.cjs rejects deliberate boundary violations.
// Each run builds a throwaway pnpm-like workspace in the OS temp dir (never in the repo tree),
// so the violations exist only for the duration of the test.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const configFile = join(repoRoot, '.dependency-cruiser.cjs');
// The package entry is <pkg>/src/main/index.mjs; the CLI lives in <pkg>/bin.
const depcruiseBin = resolve(
  dirname(fileURLToPath(import.meta.resolve('dependency-cruiser'))),
  '../../bin/dependency-cruiser.mjs',
);

// Each case starts the dependency-cruiser CLI twice; allow for slow CI machines.
const CRUISE_TIMEOUT_MS = 30_000;

interface Violation {
  from: string;
  to: string;
  rule: { name: string; severity: string };
}

interface CruiseOutcome {
  exitCode: number | null;
  violations: Violation[];
}

/** A workspace member: its path, npm dependencies, and source files. */
interface Member {
  dir: string;
  dependencies?: string[];
  files: Record<string, string>;
  /** package.json `exports`; defaults to the root entry only. */
  exports?: Record<string, string>;
}

const workspacePackages = [
  'db',
  'schemas',
  'core',
  'ledger',
  'gateway',
  'auth',
  'telemetry',
  'ui',
  'testing',
];

function writeFile(root: string, path: string, contents: string): void {
  const abs = join(root, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}

function buildWorkspace(members: Member[]): string {
  const root = mkdtempSync(join(tmpdir(), 'weir-depcruise-'));
  for (const member of members) {
    const deps = member.dependencies ?? [];
    const pkg = {
      name: member.dir.startsWith('apps/')
        ? `@weir/app-${member.dir.slice(5)}`
        : `@weir/${member.dir.slice(9)}`,
      type: 'module',
      exports: member.exports ?? { '.': './src/index.ts' },
      dependencies: Object.fromEntries(
        deps.map((d) => [d, d.startsWith('@weir/') ? 'workspace:*' : '1.0.0']),
      ),
    };
    writeFile(root, `${member.dir}/package.json`, JSON.stringify(pkg));
    for (const [file, contents] of Object.entries(member.files)) {
      writeFile(root, `${member.dir}/${file}`, contents);
    }
    for (const dep of deps) {
      const link = join(root, member.dir, 'node_modules', dep);
      mkdirSync(dirname(link), { recursive: true });
      if (dep.startsWith('@weir/')) {
        // pnpm links workspace dependencies; a junction needs no admin rights on Windows.
        symlinkSync(join(root, 'packages', dep.slice('@weir/'.length)), link, 'junction');
      } else {
        writeFile(
          root,
          `${member.dir}/node_modules/${dep}/package.json`,
          JSON.stringify({ name: dep, main: 'index.js' }),
        );
        writeFile(root, `${member.dir}/node_modules/${dep}/index.js`, 'module.exports = {};\n');
      }
    }
  }
  return root;
}

function runDepcruise(
  root: string,
  extraArgs: string[],
): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      [depcruiseBin, 'apps', 'packages', '--config', configFile, ...extraArgs],
      { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        // A non-zero exit is an expected outcome here; only failing to start is an error.
        if (error && typeof error.code !== 'number') {
          fail(error);
          return;
        }
        done({ exitCode: error ? Number(error.code) : 0, stdout });
      },
    );
  });
}

/**
 * Runs the CLI twice: once exactly as `pnpm lint:deps` does (the default `err` reporter sets the
 * exit code), and once with the JSON reporter to read the individual violations.
 */
async function cruise(root: string): Promise<CruiseOutcome> {
  const [asLint, asJson] = await Promise.all([
    runDepcruise(root, []),
    runDepcruise(root, ['--output-type', 'json']),
  ]);
  const output = JSON.parse(asJson.stdout) as { summary: { violations: Violation[] } };
  return { exitCode: asLint.exitCode, violations: output.summary.violations };
}

const leaf = (name: string): Member => ({
  dir: `packages/${name}`,
  files: { 'src/index.ts': `export const name = '${name}';\n` },
});

describe('dependency-cruiser boundaries (CONVENTIONS §2)', () => {
  describe('a workspace with deliberate violations', () => {
    let root = '';
    let outcome: CruiseOutcome = { exitCode: null, violations: [] };

    beforeAll(async () => {
      root = buildWorkspace([
        ...workspacePackages
          .filter((name) => !['core', 'ui', 'schemas', 'db', 'gateway'].includes(name))
          .map(leaf),
        {
          dir: 'packages/db',
          dependencies: ['pg'],
          files: { 'src/index.ts': "import pg from 'pg';\nexport const client = pg;\n" },
        },
        {
          // D-45: the gateway is a lower layer than core and must never import it.
          dir: 'packages/gateway',
          dependencies: ['@weir/core'],
          files: { 'src/index.ts': "export { client } from '@weir/core';\n" },
        },
        {
          dir: 'packages/core',
          dependencies: ['@weir/db', '@weir/auth', 'pg'],
          files: {
            'src/index.ts': "export { client } from '@weir/db';\n",
            // D-45: core may use only the pure authz subpath of auth, never its root.
            'src/auth.ts': "export { name } from '@weir/auth';\n",
            'src/raw.ts': "import pg from 'pg';\nexport const raw = pg;\n",
            // Type-only imports cannot open connections, so they are allowed.
            'src/types.ts': "import type pg from 'pg';\nexport type Pg = typeof pg;\n",
          },
        },
        {
          dir: 'packages/ui',
          dependencies: ['@weir/core'],
          files: { 'src/index.ts': "export { client } from '@weir/core';\n" },
        },
        {
          dir: 'packages/schemas',
          files: { 'src/index.ts': "export { name } from '../../../apps/api/src/index';\n" },
        },
        {
          dir: 'apps/sandbox',
          dependencies: ['@weir/db'],
          files: { 'src/index.ts': "export { client } from '@weir/db';\n" },
        },
        {
          dir: 'apps/api',
          dependencies: ['@weir/db', '@weir/testing'],
          files: {
            'src/index.ts': "export { client } from '@weir/db';\nexport const name = 'api';\n",
            'src/seed.ts': "export { name } from '@weir/testing';\n",
            'src/seed.test.ts': "export { name } from '@weir/testing';\n",
          },
        },
      ]);
      outcome = await cruise(root);
    }, CRUISE_TIMEOUT_MS);

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const violationsOf = (rule: string) =>
      outcome.violations.filter((v) => v.rule.name === rule).map((v) => `${v.from} -> ${v.to}`);

    it('fails the run', () => {
      expect(outcome.exitCode).not.toBe(0);
    });

    it('blocks apps/sandbox from importing anything with database access', () => {
      expect(violationsOf('boundary-apps-sandbox')).toEqual([
        'apps/sandbox/src/index.ts -> packages/db/src/index.ts',
      ]);
    });

    it('blocks apps/api from importing packages/db directly', () => {
      expect(violationsOf('boundary-apps-api')).toEqual([
        'apps/api/src/index.ts -> packages/db/src/index.ts',
      ]);
    });

    it('blocks packages/ui from importing packages/core', () => {
      expect(violationsOf('boundary-packages-ui')).toEqual([
        'packages/ui/src/index.ts -> packages/core/src/index.ts',
      ]);
    });

    it('blocks packages/gateway from importing packages/core (D-45)', () => {
      expect(violationsOf('boundary-packages-gateway')).toEqual([
        'packages/gateway/src/index.ts -> packages/core/src/index.ts',
      ]);
    });

    it('blocks packages/core from importing the root of packages/auth (D-45)', () => {
      expect(violationsOf('boundary-packages-core')).toEqual([
        'packages/core/src/auth.ts -> packages/auth/src/index.ts',
      ]);
    });

    it('blocks packages/schemas from importing other workspace code (D-45)', () => {
      expect(violationsOf('boundary-packages-schemas')).toEqual([
        'packages/schemas/src/index.ts -> apps/api/src/index.ts',
      ]);
    });

    it('blocks a raw Postgres client outside packages/db', () => {
      const raw = violationsOf('no-raw-db-client');
      expect(raw).toHaveLength(1);
      expect(raw[0]).toMatch(/^packages\/core\/src\/raw\.ts -> .*node_modules\/pg\//);
    });

    it('blocks packages from importing apps, including by relative path', () => {
      expect(violationsOf('no-package-to-app')).toEqual([
        'packages/schemas/src/index.ts -> apps/api/src/index.ts',
      ]);
      expect(violationsOf('no-cross-package-relative-import')).toEqual([
        'packages/schemas/src/index.ts -> apps/api/src/index.ts',
      ]);
    });

    it('allows @weir/testing only in test files', () => {
      expect(violationsOf('testing-only-in-tests')).toEqual([
        'apps/api/src/seed.ts -> packages/testing/src/index.ts',
      ]);
    });

    it('reports nothing else', () => {
      const expectedRules = new Set([
        'boundary-apps-sandbox',
        'boundary-apps-api',
        'boundary-packages-ui',
        'boundary-packages-gateway',
        'boundary-packages-core',
        'boundary-packages-schemas',
        'no-raw-db-client',
        'no-package-to-app',
        'no-cross-package-relative-import',
        'testing-only-in-tests',
      ]);
      expect(outcome.violations.filter((v) => !expectedRules.has(v.rule.name))).toEqual([]);
    });
  });

  describe('the raw database client (SEC-02, BUILD_PLAN T0.3)', () => {
    let root = '';
    let outcome: CruiseOutcome = { exitCode: null, violations: [] };

    beforeAll(async () => {
      root = buildWorkspace([
        ...workspacePackages.filter((name) => !['core', 'db'].includes(name)).map(leaf),
        {
          dir: 'packages/db',
          dependencies: ['pg', 'drizzle-orm'],
          files: {
            // Mirrors the real package: only client.ts creates pools; index exports withTenant.
            'src/client.ts':
              "import pg from 'pg';\nimport { drizzle } from 'drizzle-orm/node-postgres';\nexport const openDatabase = () => drizzle(new pg.Pool());\n",
            'src/index.ts':
              "import { openDatabase } from './client';\nexport const withTenant = () => openDatabase();\n",
            'node_modules/drizzle-orm/node-postgres/index.js': 'module.exports = {};\n',
          },
        },
        {
          dir: 'packages/core',
          dependencies: ['@weir/db', 'pg', 'drizzle-orm'],
          files: {
            'src/index.ts': "export { withTenant } from '@weir/db';\n",
            // The query builder does not open connections, so it is allowed.
            'src/query.ts': "export { sql } from 'drizzle-orm';\n",
            'src/pg.ts': "import pg from 'pg';\nexport const pool = new pg.Pool();\n",
            'src/drizzle.ts': "export { drizzle } from 'drizzle-orm/node-postgres';\n",
            'src/deep.ts': "export { openDatabase } from '../../db/src/client';\n",
            // Test files get no exemption: tests use withTenant and @weir/testing.
            'src/pool.int.test.ts': "import pg from 'pg';\nexport const pool = new pg.Pool();\n",
            'node_modules/drizzle-orm/node-postgres/index.js': 'module.exports = {};\n',
          },
        },
        // The CLI is pointed at apps/ as well, so it must exist.
        { dir: 'apps/sandbox', files: { 'src/index.ts': 'export {};\n' } },
      ]);
      outcome = await cruise(root);
    }, CRUISE_TIMEOUT_MS);

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const rawClientImports = () =>
      outcome.violations
        .filter((v) => v.rule.name === 'no-raw-db-client')
        .map((v) => `${v.from} -> ${v.to.replace(/^.*node_modules\//, 'node_modules/')}`)
        .sort();

    it('fails lint when pg, a Drizzle driver or packages/db/src/client is imported elsewhere', () => {
      expect(outcome.exitCode).not.toBe(0);
      expect(rawClientImports()).toEqual([
        'packages/core/src/deep.ts -> packages/db/src/client.ts',
        'packages/core/src/drizzle.ts -> node_modules/drizzle-orm/node-postgres/index.js',
        'packages/core/src/pg.ts -> node_modules/pg/index.js',
        'packages/core/src/pool.int.test.ts -> node_modules/pg/index.js',
      ]);
    });

    it('allows packages/db itself, withTenant through @weir/db and the query builder', () => {
      const offenders = outcome.violations.map((v) => v.from);
      expect(offenders.filter((from) => from.startsWith('packages/db/'))).toEqual([]);
      expect(offenders).not.toContain('packages/core/src/index.ts');
      expect(offenders).not.toContain('packages/core/src/query.ts');
    });
  });

  describe('a workspace that follows the rules', () => {
    let root = '';

    beforeAll(() => {
      root = buildWorkspace([
        ...workspacePackages
          .filter((name) => !['core', 'db', 'gateway', 'auth'].includes(name))
          .map(leaf),
        {
          dir: 'packages/db',
          dependencies: ['pg'],
          files: { 'src/index.ts': "import pg from 'pg';\nexport const client = pg;\n" },
        },
        {
          dir: 'packages/gateway',
          dependencies: ['@weir/db', '@weir/ledger', '@weir/schemas'],
          files: {
            'src/index.ts':
              "export { client } from '@weir/db';\nexport { name } from '@weir/ledger';\nexport { name as s } from '@weir/schemas';\n",
          },
        },
        {
          dir: 'packages/auth',
          exports: { '.': './src/index.ts', './authz': './src/authz.ts' },
          files: {
            'src/index.ts': "export const name = 'auth';\n",
            'src/authz.ts': 'export const authorize = () => true;\n',
          },
        },
        {
          // D-45: core may import the gateway and the pure authz subpath of auth.
          dir: 'packages/core',
          dependencies: ['@weir/db', '@weir/schemas', '@weir/gateway', '@weir/auth'],
          files: {
            'src/index.ts':
              "export { client } from '@weir/db';\nexport { name } from '@weir/schemas';\nexport { client as gateway } from '@weir/gateway';\nexport { authorize } from '@weir/auth/authz';\n",
          },
        },
        {
          dir: 'apps/api',
          dependencies: ['@weir/core', '@weir/gateway', '@weir/testing'],
          files: {
            'src/index.ts':
              "export { client } from '@weir/core';\nexport { client as g } from '@weir/gateway';\n",
            'src/index.test.ts': "export { name } from '@weir/testing';\n",
          },
        },
        {
          dir: 'apps/sandbox',
          dependencies: ['@weir/schemas', '@weir/telemetry'],
          files: {
            'src/index.ts':
              "export { name } from '@weir/schemas';\nexport { name as t } from '@weir/telemetry';\n",
          },
        },
      ]);
    });

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it(
      'passes with no violations',
      async () => {
        const outcome = await cruise(root);
        expect(outcome.violations).toEqual([]);
        expect(outcome.exitCode).toBe(0);
      },
      CRUISE_TIMEOUT_MS,
    );
  });
});
