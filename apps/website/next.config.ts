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

// The site has no sign-in link: people run their own copy of Weir. /sign-in still forwards to the
// console this site is deployed beside, for anyone who has it saved.
const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  async redirects() {
    return [
      { source: '/sign-in', destination: appUrl, permanent: false },
      { source: '/sign-up', destination: '/install', permanent: false },
      { source: '/about', destination: '/', permanent: true },
      // The installer is a file on the newest GitHub release, so this never needs a deploy. It
      // answers with GitHub's 404 until the first release has one (src/install.ts).
      {
        source: '/install.sh',
        destination: 'https://github.com/morganzwest/weir/releases/latest/download/install.sh',
        permanent: false,
      },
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
