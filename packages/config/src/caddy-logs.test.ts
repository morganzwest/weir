import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// What Caddy writes to its logs, in the production stack and in the self-hosted one. Reads the
// Caddyfiles as text, so it needs neither Docker nor Caddy.

const read = (path: string): string =>
  readFileSync(new URL(`../../../infra/${path}`, import.meta.url), 'utf8');

const FILES = [
  'compose/Caddyfile',
  ...readdirSync(new URL('../../../infra/selfhost/caddy/', import.meta.url)).map(
    (name) => `selfhost/caddy/${name}`,
  ),
];
/** Files Caddy starts from; the others are imported by these. */
const MAIN_FILES = FILES.filter((path) => !path.endsWith('.caddy'));

/** Directives: lines without indentation, comments and blank lines. */
const linesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

/** Lines of the filter on the default logger, from the global options block. */
function defaultLogFilter(text: string): string[] {
  const globalOptions = text.match(/^\{\n([\s\S]*?)^\}/m)?.[1] ?? '';
  const log = globalOptions.match(/^\tlog \{\n([\s\S]*?)^\t\}/m)?.[1] ?? '';
  return linesOf(log.match(/^\t\tformat filter \{\n([\s\S]*?)^\t\t\}/m)?.[1] ?? '');
}

/** The address as the filter's `request>uri regexp` lines leave it, applied in order. */
const loggedAddress = (filter: string[], address: string): string =>
  filter
    .map((line) => line.split(/\s+/))
    .filter(([field, kind]) => field === 'request>uri' && kind === 'regexp')
    .reduce((uri, [, , pattern = '', value = '']) => {
      return uri.replace(new RegExp(pattern, 'g'), value);
    }, address);

describe('Caddy logs', () => {
  it('covers both setups', () => {
    expect(MAIN_FILES).toEqual(
      expect.arrayContaining([
        'compose/Caddyfile',
        'selfhost/caddy/Caddyfile',
        'selfhost/caddy/Caddyfile.local',
      ]),
    );
  });

  describe.each(MAIN_FILES)('%s', (path) => {
    const filter = defaultLogFilter(read(path));

    it.each([
      ['/verify-email?token=abc', '/verify-email?REDACTED'],
      ['/?a=1&b=2', '/?REDACTED'],
      ['/invite/abc', '/invite/REDACTED'],
      ['/invite/abc?from=mail', '/invite/REDACTED?REDACTED'],
      ['/acme/ws_1/runs', '/acme/ws_1/runs'],
    ])('logs %s as %s', (address, logged) => {
      expect(loggedAddress(filter, address)).toBe(logged);
    });

    it('leaves out request and response headers', () => {
      expect(filter).toContain('request>headers delete');
      expect(filter).toContain('resp_headers delete');
    });
  });

  // A logger with options of its own does not use the filter of the default logger.
  it.each(FILES)('%s sends every log through the default logger', (path) => {
    const logs = linesOf(read(path)).filter((line) => /^log\b(?!_)/.test(line));
    const withOptions = logs.filter((line) => line !== 'log');
    expect(withOptions).toEqual(MAIN_FILES.includes(path) ? ['log {'] : []);
  });
});
