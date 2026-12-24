import { describe, expect, it } from 'vitest';
import { colourEnabled, formatTable, Output, statusLabel } from './output';
import { Capture } from './test-helpers';

const tty = { write: () => true, isTTY: true };
const pipe = { write: () => true, isTTY: false };

describe('colourEnabled', () => {
  it('colours a TTY only', () => {
    expect(colourEnabled(tty, {}, false)).toBe(true);
    expect(colourEnabled(pipe, {}, false)).toBe(false);
  });

  it('honours NO_COLOR, TERM=dumb, --no-color and FORCE_COLOR', () => {
    expect(colourEnabled(tty, { NO_COLOR: '1' }, false)).toBe(false);
    expect(colourEnabled(tty, { TERM: 'dumb' }, false)).toBe(false);
    expect(colourEnabled(tty, {}, true)).toBe(false);
    expect(colourEnabled(pipe, { FORCE_COLOR: '1' }, false)).toBe(true);
    expect(colourEnabled(pipe, { FORCE_COLOR: '1' }, true)).toBe(false);
  });
});

describe('Output', () => {
  it('writes results to stdout and notes to stderr, without ANSI when not a TTY', () => {
    const stdout = new Capture();
    const stderr = new Capture();
    const out = new Output({
      stdout,
      stderr,
      env: {},
      json: false,
      quiet: false,
      verbose: false,
      noColor: false,
    });
    out.table(['ID', 'STATUS'], [['run_1', statusLabel('completed')]], (c, raw, padded) =>
      c === 1 ? out.status(padded, raw) : padded,
    );
    out.info('note');
    expect(stdout.text).toBe('ID      STATUS\nrun_1   ✓ completed\n');
    expect(stdout.text).not.toMatch(new RegExp(`${String.fromCharCode(27)}\\[`));
    expect(stderr.text).toBe('note\n');
  });

  it('colours when forced', () => {
    const stdout = new Capture();
    const out = new Output({
      stdout,
      stderr: new Capture(),
      env: { FORCE_COLOR: '1' },
      json: false,
      quiet: false,
      verbose: false,
      noColor: false,
    });
    out.line(out.paint('green', 'ok'));
    expect(stdout.text).toMatch(new RegExp(`${String.fromCharCode(27)}\\[`));
  });

  it('silences info with --quiet but never errors', () => {
    const stderr = new Capture();
    const out = new Output({
      stdout: new Capture(),
      stderr,
      env: {},
      json: false,
      quiet: true,
      verbose: false,
      noColor: false,
    });
    out.info('hidden');
    out.error('shown');
    expect(stderr.text).toBe('shown\n');
  });
});

describe('statusLabel', () => {
  it('pairs an icon with a word', () => {
    expect(statusLabel('failed')).toBe('✕ failed');
    expect(statusLabel('pending')).toBe('◷ waiting');
    expect(statusLabel('running')).toBe('● running');
  });

  it('pads by display width', () => {
    const [, row] = formatTable(['A', 'B'], [['✓ x', 'y']]);
    expect(row?.cells[0]).toBe('✓ x');
  });
});
