// Every top-level console route must be a reserved organisation slug (D-02), or an organisation
// could take a slug that `/[org]` can never reach because the static route wins.

import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isReservedSlug } from '@weir/schemas';
import { describe, expect, it } from 'vitest';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');

/** Static first URL segments under `dir`, looking through route groups such as `(auth)`. */
function topLevelSegments(dir: string): string[] {
  const segments: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.startsWith('(') && name.endsWith(')')) {
      segments.push(...topLevelSegments(join(dir, name)));
      continue;
    }
    // Dynamic segments, private folders and parallel-route slots are not URL segments.
    if (name.startsWith('[') || name.startsWith('_') || name.startsWith('@')) continue;
    // `%5Fui` is how Next.js spells a literal `_ui` segment.
    segments.push(decodeURIComponent(name));
  }
  return segments;
}

describe('reserved organisation slugs (D-02)', () => {
  it('finds the top-level routes', () => {
    expect(topLevelSegments(APP_DIR)).toEqual(
      expect.arrayContaining(['api', 'health', 'sign-in', 'sign-out', 'verify-email', '_ui']),
    );
  });

  it.each(topLevelSegments(APP_DIR))('reserves the top-level route /%s', (segment) => {
    expect(isReservedSlug(segment)).toBe(true);
  });
});
