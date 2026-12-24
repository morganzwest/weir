// @ts-check
/**
 * Architectural boundaries for the Weir monorepo (docs/CONVENTIONS.md §2, CLAUDE.md golden rule 1).
 *
 * Paths are matched after resolution, so `import '@weir/db'` (resolved through the pnpm
 * workspace symlink to `packages/db/src/...`) and a relative `../../packages/db/src` import are
 * caught by the same rule.
 *
 * The rules are proven by packages/config/src/dependency-cruiser.test.ts, which builds a
 * throwaway workspace containing deliberate violations and asserts that this config rejects them.
 * Change the allow-lists here (in their own PR) before code that needs a new edge.
 */

/** Workspace packages every source may use for build tooling only (tsconfig, Vitest presets). */
const TOOLING = ['config'];

/**
 * Allow-lists from CONVENTIONS §2 and D-45: a listed source may import only these workspace
 * packages. An entry with a slash names one module (a subpath export) rather than a package:
 * `auth/src/authz` allows `@weir/auth/authz` and nothing else of packages/auth.
 * `testing` is additionally allowed everywhere, but only from test files (see `testing-only-in-tests`).
 * @type {Record<string, string[]>}
 */
const ALLOWED = {
  // providers: the key test call for Settings > Model providers (D-117).
  // D-186: the Code view generates TypeScript with @weirlabs/sdk/codegen.
  'apps/console': ['ui', 'core', 'schemas', 'auth', 'providers', 'telemetry', 'sdk'],
  // "db (via core only)": apps/api reaches the database through core and gateway, never directly.
  'apps/api': ['core', 'gateway', 'schemas', 'auth', 'providers', 'telemetry'],
  'apps/engine': ['core', 'engine', 'gateway', 'providers', 'knowledge', 'schemas', 'telemetry'],
  // Nothing with database access.
  'apps/sandbox': ['schemas', 'telemetry'],
  'packages/schemas': [],
  'packages/telemetry': [],
  'packages/db': ['schemas', 'telemetry'],
  'packages/ledger': ['db', 'schemas', 'telemetry'],
  // D-45: the gateway sits below core; it never imports core (golden rule 2 without a cycle).
  'packages/gateway': ['db', 'ledger', 'schemas', 'telemetry'],
  // Never core: Better Auth hooks that need domain services are wired in apps/console (D-45).
  'packages/auth': ['db', 'schemas', 'telemetry'],
  'packages/providers': ['schemas', 'telemetry'],
  'packages/knowledge': ['db', 'providers', 'schemas', 'telemetry'],
  // D-106: core and engine seal and open secrets through the vault (SEC-03).
  // D-111: the seed hashes the reference owner's password with Better Auth's hasher.
  'packages/core': [
    'db',
    'schemas',
    'ledger',
    'gateway',
    'telemetry',
    'vault',
    'auth/src/authz',
    'auth/src/password',
    // T7.2, D-160: the pure "Require two-factor" rules, for the admin view of members.
    'auth/src/two-factor-policy',
    // D-281: approval emails use the same SMTP sender and templates as the sign-in emails.
    'auth/src/email',
    // D-122: the console's Test retrieval runs the same hybrid retrieval (no parsers, no adapters).
    'knowledge/src/retrieve',
    // D-318: the built-in embedding model's address and query vectors (no provider key, no db).
    'knowledge/src/local',
    // T7.10: MCP connectors (test a connection, list its tools).
    'mcp-client',
    // D-218, D-219: HubSpot help desk and Teams clients (connect, poll, test cards, deliver).
    'integrations',
  ],
  'packages/engine': [
    'db',
    'ledger',
    'gateway',
    'providers',
    'knowledge',
    'schemas',
    'telemetry',
    'vault',
    // T7.10: MCP connector steps and agent tool calls.
    'mcp-client',
    // D-218: the HubSpot reply channel.
    'integrations',
  ],
  // T7.10: the outbound MCP client; no database.
  'packages/mcp-client': ['schemas'],
  // D-218, D-219: HubSpot and Teams HTTP clients; no database.
  'packages/integrations': ['schemas'],
  // D-106: envelope encryption only; no database, no other workspace package.
  'packages/vault': [],
  // Presentational only: no data fetching, no core imports. Shared zod types are fine.
  'packages/ui': ['schemas'],
  // D-186: the published SDK stands alone (no workspace package at runtime).
  'packages/sdk': [],
  // D-349: the published CLI depends on @weirlabs/sdk only (and Node built-ins).
  'packages/cli': ['sdk'],
};

/** Matches test files and test-only directories. */
const TEST_FILE = '(\\.(test|spec|int\\.test|e2e)\\.[cm]?[jt]sx?$)|(/(test|tests|e2e|__tests__)/)';

/**
 * Modules that open Postgres connections. Only packages/db may import them.
 * Matches both resolved paths (node_modules/.pnpm/.../node_modules/pg/...) and bare names that
 * could not be resolved because the importing package does not declare them, plus
 * packages/db's own pool factory (packages/db/src/client.ts), which @weir/db does not export.
 */
const RAW_DB_CLIENT =
  '((^|/node_modules/)(@types/)?(pg|pg-pool|pg-native|postgres|@neondatabase/serverless|@electric-sql/pglite|drizzle-orm/(node-postgres|postgres-js|pg-proxy|pglite|neon-http|neon-serverless|vercel-postgres|xata-http|aws-data-api))(/|$))|^packages/db/src/client[.][cm]?[jt]s$';

const escapeRegExp = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Extra workspace packages a source's test files (TEST_FILE) may import, for fixtures only; its
 * runtime code still follows ALLOWED. D-107: engine integration tests run the reference tenant's
 * seeded flows from @weir/core.
 * @type {Record<string, string[]>}
 */
const ALLOWED_IN_TESTS = {
  'packages/engine': ['core'],
  // D-158: the SSO integration test signs in through Better Auth end to end.
  // D-251: the SharePoint test ingests documents and retrieves them to check the permission mirror.
  'packages/core': ['auth', 'knowledge'],
  // D-186: the SDK's tests parse what it builds with the platform schemas and round-trip the
  // seeded flows; the api's tests run the SDK client against the real routes.
  'packages/sdk': ['schemas', 'core'],
  'apps/api': ['sdk'],
};

/** @type {import('dependency-cruiser').IForbiddenRuleType[]} */
const allowListRules = Object.entries(ALLOWED).flatMap(([source, allowed]) => {
  const permittedFor = (/** @type {string[]} */ names) =>
    [...names, ...TOOLING, 'testing']
      .map((name) =>
        name.includes('/')
          ? `packages/${escapeRegExp(name)}[.][cm]?[jt]sx?$`
          : `packages/${escapeRegExp(name)}/`,
      )
      .concat(`${escapeRegExp(source)}/`);
  const permitted = permittedFor(allowed);
  const testExtras = ALLOWED_IN_TESTS[source] ?? [];
  const rule = {
    name: `boundary-${source.replace('/', '-')}`,
    comment: `${source} may only import workspace packages: ${allowed.join(', ') || 'none'} (CONVENTIONS §2, D-45).`,
    severity: /** @type {const} */ ('error'),
    from: {
      path: `^${escapeRegExp(source)}/`,
      ...(testExtras.length > 0 ? { pathNot: TEST_FILE } : {}),
    },
    to: { path: '^(apps|packages)/', pathNot: `^(${permitted.join('|')})` },
  };
  if (testExtras.length === 0) return [rule];
  const testPermitted = permittedFor([...allowed, ...testExtras]);
  return [
    rule,
    {
      name: `boundary-${source.replace('/', '-')}-tests`,
      comment: `${source} test files may also import: ${testExtras.join(', ')} (D-107).`,
      severity: /** @type {const} */ ('error'),
      from: { path: `^${escapeRegExp(source)}/.*(${TEST_FILE})` },
      to: { path: '^(apps|packages)/', pathNot: `^(${testPermitted.join('|')})` },
    },
  ];
});

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    ...allowListRules,
    {
      name: 'auth-store-only-in-auth',
      comment:
        '@weir/db/auth hands Better Auth a database handle for the identity tables. Only packages/auth may use it; everything else goes through withTenant() (D-81).',
      severity: 'error',
      from: { pathNot: '^packages/(auth|db)/' },
      to: { path: '^packages/db/src/auth-store[.][cm]?[jt]s$' },
    },
    {
      name: 'no-raw-db-client',
      comment:
        'Only packages/db may create Postgres clients (pg, postgres, drizzle drivers). Use withTenant() from @weir/db (CLAUDE.md golden rule 1).',
      severity: 'error',
      from: { pathNot: '^packages/db/' },
      // Type-only imports (for example `import type { PoolClient } from 'pg'`) cannot open connections.
      to: { path: RAW_DB_CLIENT, dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'no-package-to-app',
      comment: 'Packages must never depend on apps.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'no-cross-package-relative-import',
      comment:
        'Import other workspace packages by name (@weir/x), never by relative path into their sources.',
      severity: 'error',
      from: { path: '^(apps|packages)/([^/]+)/' },
      to: { dependencyTypes: ['local'], path: '^(apps|packages)/', pathNot: '^$1/$2/' },
    },
    {
      name: 'testing-only-in-tests',
      comment: '@weir/testing (factories, Testcontainers) may only be imported from test files.',
      severity: 'error',
      from: { path: '^(apps|packages)/', pathNot: [TEST_FILE, '^packages/testing/'] },
      to: { path: '^packages/testing/' },
    },
    {
      name: 'no-circular',
      comment:
        'Circular dependencies make initialisation order fragile and hide layering mistakes.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'not-to-unresolvable',
      comment:
        'The module cannot be resolved. Usually a missing dependency in the importing package.json (pnpm is strict).',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'no-non-package-json',
      comment: 'Every npm import must be declared in the importing package.json.',
      severity: 'error',
      from: {},
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'not-to-dev-dep',
      comment: 'Runtime code must not import devDependencies. Move the package to dependencies.',
      severity: 'error',
      from: { path: '^(apps|packages)/[^/]+/src/', pathNot: TEST_FILE },
      to: { dependencyTypes: ['npm-dev'], dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'no-duplicate-dep-types',
      comment: 'A package is listed in both dependencies and devDependencies.',
      severity: 'warn',
      from: {},
      to: { moreThanOneDependencyType: true, dependencyTypesNot: ['type-only'] },
    },
  ],
  options: {
    // node_modules must not be excluded: `no-raw-db-client` needs to see edges into it.
    doNotFollow: { path: '(^|/)node_modules/' },
    // Generated, gitignored output too: Playwright's HTML report bundles its trace viewer as JS.
    exclude: {
      path: '(^|/)(dist|coverage|\\.next|\\.turbo|playwright-report|test-results)/',
    },
    tsPreCompilationDeps: true,
    combinedDependencies: false,
    preserveSymlinks: false,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['types', 'import', 'require', 'node', 'default'],
      mainFields: ['module', 'main', 'types', 'typings'],
      extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.json', '.d.ts'],
    },
    skipAnalysisNotInRules: true,
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
};
