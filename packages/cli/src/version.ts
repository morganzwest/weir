// The CLI's and the SDK's versions, read from their package.json files so they can never drift
// from what npm installed. Printed by `weir --version` and sent in the User-Agent.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The version in the nearest package.json named `name`, walking up from `start`. */
function versionFrom(start: string, name: string): string {
  let dir = start;
  for (;;) {
    const path = join(dir, 'package.json');
    if (existsSync(path)) {
      const pkg = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; version?: string };
      if (pkg.name === name && pkg.version) return pkg.version;
    }
    const parent = dirname(dir);
    if (parent === dir) return '0.0.0';
    dir = parent;
  }
}

let cached: { cli: string; sdk: string } | undefined;

export function versions(): { cli: string; sdk: string } {
  if (cached) return cached;
  const here = dirname(fileURLToPath(import.meta.url));
  let sdk = '0.0.0';
  try {
    sdk = versionFrom(
      dirname(fileURLToPath(import.meta.resolve('@weirlabs/sdk'))),
      '@weirlabs/sdk',
    );
  } catch {
    // Not resolvable (a broken install); the version line says 0.0.0.
  }
  cached = { cli: versionFrom(here, '@weirlabs/cli'), sdk };
  return cached;
}

export const userAgent = (): string => {
  const v = versions();
  return `weir-cli/${v.cli} sdk/${v.sdk}`;
};
