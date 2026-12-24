import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// `pnpm dev` reads the repository root .env like the other apps (D-66); variables already set in
// the environment win.
const rootEnv = path.join(repoRoot, '.env');
if (process.env.NODE_ENV !== 'production' && existsSync(rootEnv)) {
  process.loadEnvFile(rootEnv);
}

// "Sign in" and "Create an account" go to the Weir app (the console); /sign-in and /sign-up on the
// website forward there too (D-334).
const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  async redirects() {
    return [
      { source: '/sign-in', destination: appUrl, permanent: false },
      { source: '/sign-up', destination: `${appUrl}/sign-up`, permanent: false },
      // The blog's first post lived at /blog-post before posts had their own addresses (D-344).
      {
        source: '/blog-post',
        destination: '/blog/dont-give-your-ai-agent-an-api-key',
        permanent: true,
      },
    ];
  },
  // <page>.md serves a page's Markdown twin (D-336), built by src/app/markdown/[...path].
  async rewrites() {
    return {
      beforeFiles: [
        { source: '/docs.md', destination: '/markdown/docs' },
        { source: '/docs/:slug([a-z0-9-]+)\\.md', destination: '/markdown/docs/:slug' },
        { source: '/guides/:slug([a-z0-9-]+)\\.md', destination: '/markdown/guides/:slug' },
        { source: '/blog/:slug([a-z0-9-]+)\\.md', destination: '/markdown/blog/:slug' },
        { source: '/api-reference.md', destination: '/markdown/api-reference' },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  poweredByHeader: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
  reactStrictMode: true,
};

export default nextConfig;
