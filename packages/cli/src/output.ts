// Output rules (the plan's "Output rules"): results to stdout, everything else to stderr; colour
// only on a TTY without NO_COLOR or TERM=dumb (FORCE_COLOR turns it on, --no-color off); status is
// always an icon and a word; IDs are printed in full.

import { styleText } from 'node:util';

export interface Stream {
  write(text: string): unknown;
  isTTY?: boolean;
}

export type Env = Readonly<Record<string, string | undefined>>;

type Style = Parameters<typeof styleText>[0];

/** Whether to colour output written to `stream`. */
export function colourEnabled(stream: Stream, env: Env, noColor: boolean): boolean {
  if (noColor) return false;
  const force = env.FORCE_COLOR;
  if (force !== undefined && force !== '' && force !== '0' && force !== 'false') return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  return stream.isTTY === true;
}

export interface OutputOptions {
  stdout: Stream;
  stderr: Stream;
  env: Env;
  json: boolean;
  quiet: boolean;
  verbose: boolean;
  noColor: boolean;
}

export class Output {
  readonly json: boolean;
  readonly quiet: boolean;
  readonly verbose: boolean;
  readonly #stdout: Stream;
  readonly #stderr: Stream;
  readonly #colourOut: boolean;
  readonly #colourErr: boolean;

  constructor(options: OutputOptions) {
    this.json = options.json;
    this.quiet = options.quiet;
    this.verbose = options.verbose;
    this.#stdout = options.stdout;
    this.#stderr = options.stderr;
    this.#colourOut = colourEnabled(options.stdout, options.env, options.noColor);
    this.#colourErr = colourEnabled(options.stderr, options.env, options.noColor);
  }

  /** A result line on stdout. */
  line(text = ''): void {
    this.#stdout.write(`${text}\n`);
  }

  /** A JSON document on stdout, as the API returned it. */
  printJson(value: unknown): void {
    this.#stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }

  /** One NDJSON line on stdout (streams). */
  ndjson(value: unknown): void {
    this.#stdout.write(`${JSON.stringify(value)}\n`);
  }

  /** Progress, notes and warnings on stderr; silent with --quiet. */
  info(text = ''): void {
    if (!this.quiet) this.#stderr.write(`${text}\n`);
  }

  /** Errors on stderr, never silenced. */
  error(text: string): void {
    this.#stderr.write(`${text}\n`);
  }

  /** A --verbose request line on stderr. */
  debug(text: string): void {
    if (this.verbose) this.#stderr.write(`${this.dimErr(text)}\n`);
  }

  /** Colours text bound for stdout. */
  paint(style: Style, text: string): string {
    return this.#colourOut ? styleText(style, text, { validateStream: false }) : text;
  }

  /** Colours text bound for stderr. */
  paintErr(style: Style, text: string): string {
    return this.#colourErr ? styleText(style, text, { validateStream: false }) : text;
  }

  dimErr(text: string): string {
    return this.paintErr('dim', text);
  }

  /** A table on stdout: columns padded to the widest cell; `colour` styles a padded cell. */
  table(
    header: readonly string[],
    rows: readonly (readonly string[])[],
    colour?: (column: number, cell: string, padded: string) => string,
  ): void {
    for (const line of formatTable(header, rows)) {
      const cells = line.cells.map((padded, i) =>
        line.header
          ? this.paint('bold', padded)
          : colour
            ? colour(i, line.raw[i] ?? '', padded)
            : padded,
      );
      this.line(cells.join('   ').trimEnd());
    }
  }

  /** A status cell with its colour. */
  status(padded: string, raw: string): string {
    return this.paint(statusStyle(raw), padded);
  }
}

interface TableLine {
  header: boolean;
  raw: string[];
  cells: string[];
}

/** Display width: what the terminal shows, counting each code point once. */
const width = (text: string) => [...text].length;

export function formatTable(
  header: readonly string[],
  rows: readonly (readonly string[])[],
): TableLine[] {
  const widths = header.map((h, i) =>
    Math.max(width(h), ...rows.map((row) => width(row[i] ?? ''))),
  );
  const pad = (cells: readonly string[]) =>
    cells.map((cell, i) =>
      i === cells.length - 1
        ? cell
        : cell + ' '.repeat(Math.max(0, (widths[i] ?? 0) - width(cell))),
    );
  return [
    { header: true, raw: [...header], cells: pad(header) },
    ...rows.map((row) => ({ header: false, raw: [...row], cells: pad(row) })),
  ];
}

const ICONS: Readonly<Record<string, string>> = {
  completed: '✓',
  approved: '✓',
  accepted: '✓',
  active: '✓',
  passed: '✓',
  failed: '✕',
  rejected: '✕',
  blocked: '✕',
  cancelled: '✕',
  withdrawn: '✕',
  waiting: '◷',
  pending: '◷',
  queued: '◷',
  paused: '◷',
  retrying: '●',
  running: '●',
  draft: '○',
  skipped: '–',
};

/** `✓ completed`: an icon and the word, never colour alone. */
export const statusLabel = (status: string): string =>
  `${ICONS[status] ?? '•'} ${status === 'pending' ? 'waiting' : status}`;

function statusStyle(label: string): Style {
  const icon = label.trim().charAt(0);
  if (icon === '✓') return 'green';
  if (icon === '✕') return 'red';
  if (icon === '◷') return 'yellow';
  if (icon === '●') return 'blue';
  return 'reset';
}
