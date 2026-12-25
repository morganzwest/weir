import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// `pnpm dev` reads the repository root .env like the other apps (D-66); variables already set in
// the environment win. Containers get their environment from compose instead.
const rootEnv = path.join(repoRoot, '.env');
if (process.env.NODE_ENV !== 'production' && existsSync(rootEnv)) {
  process.loadEnvFile(rootEnv);
}

// The console's live stream is same-origin `/v1/stream` (D-90), so the session cookie goes with it
// and no CORS is needed. In production Caddy sends that path on the console host straight to the
// api; elsewhere (`pnpm dev`, E2E) Next.js proxies it to WEIR_API_URL.
const apiUrl = (process.env.WEIR_API_URL ?? 'http://127.0.0.1:3001').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  // A second dev server on the same checkout (parallel E2E runs) needs its own build folder:
  // `next dev` refuses to start while another holds `.next`. Default `.next`.
  distDir: process.env.WEIR_NEXT_DIST_DIR || '.next',
  async rewrites() {
    return {
      beforeFiles: [{ source: '/v1/stream', destination: `${apiUrl}/v1/stream` }],
      afterFiles: [],
      fallback: [],
    };
  },
  // SPEC §7.1: the web container runs Next.js standalone output (see Dockerfile).
  output: 'standalone',
  // Trace files from the monorepo root so workspace packages land in the standalone output.
  outputFileTracingRoot: repoRoot,
  // The setup guide's "Start with a sample" reads the hospitality kit's knowledge files at run time
  // (R4, D-210, server/sample-kit.ts); the welcome is on Overview and the guide.
  outputFileTracingIncludes: {
    '/[org]/[ws]/overview': ['../../packages/knowledge/fixtures/nqg/**'],
    '/[org]/[ws]/setup': ['../../packages/knowledge/fixtures/nqg/**'],
  },
  turbopack: { root: repoRoot },
  // Workspace packages export TypeScript sources.
  transpilePackages: [
    '@weir/ui',
    '@weir/telemetry',
    '@weir/auth',
    '@weir/core',
    '@weir/db',
    '@weir/gateway',
    '@weir/integrations',
    '@weir/ledger',
    '@weir/providers',
    '@weir/schemas',
    '@weirlabs/sdk',
    '@weir/vault',
  ],
  // Loaded with require() at runtime instead of being bundled: the OTel SDK and pino rely on
  // dynamic requires and worker files that bundlers break.
  serverExternalPackages: [
    '@opentelemetry/sdk-node',
    '@opentelemetry/exporter-trace-otlp-http',
    '@opentelemetry/exporter-metrics-otlp-http',
    '@opentelemetry/sdk-metrics',
    '@opentelemetry/sdk-trace',
    '@opentelemetry/resources',
    'pino',
    // Postgres driver and SMTP client: Node built-ins and optional native modules.
    'pg',
    // Job producer of @weir/db (D-103): ESM with dynamic telemetry hooks; load it as is.
    'pg-boss',
    'nodemailer',
  ],
  poweredByHeader: false,
  // The browser tests turn off the `next dev` badge, which sits on top of the account menu button.
  ...(process.env.WEIR_NEXT_DEV_BADGE === 'off' ? { devIndicators: false as const } : {}),
  // Stop `next dev` from writing an untracked apps/console/AGENTS.md; agent guidance lives in CLAUDE.md.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
    // Knowledge uploads (D-121): up to 20 MB of files per "Add source", plus form overhead.
    serverActions: { bodySizeLimit: '21mb' },
  },
  reactStrictMode: true,
};

export default nextConfig;
