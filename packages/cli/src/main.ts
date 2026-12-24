// The entry point: route argv to a command, run it, print errors, and return the exit code.

import type { SecretBackend } from './auth/credentials';
import { bool, type CommandSpec, commandHelp, overviewHelp, route, str } from './command';
import { accountCommands } from './commands/account';
import { flowsCommands } from './commands/flows';
import { operateCommands } from './commands/operate';
import { Context } from './context';
import { CliError, EXIT, toCliError } from './errors';
import { type Env, Output, type Stream } from './output';
import type { Terminal } from './prompt';
import { versions } from './version';

export const COMMANDS: readonly CommandSpec[] = [
  ...accountCommands,
  ...operateCommands,
  ...flowsCommands,
];

export interface MainDeps {
  stdout: Stream;
  stderr: Stream & NodeJS.WritableStream;
  stdin: Terminal['stdin'];
  env: Env;
  cwd: string;
  fetch?: typeof fetch;
  now?: () => Date;
  keychain?: () => Promise<SecretBackend | null>;
  signal?: AbortSignal;
}

export async function main(argv: readonly string[], deps: MainDeps): Promise<number> {
  // Before parsing, so a usage error is still printed with the right colour rules.
  const early = new Output({
    stdout: deps.stdout,
    stderr: deps.stderr,
    env: deps.env,
    json: false,
    quiet: false,
    verbose: false,
    noColor: argv.includes('--no-color'),
  });
  let routed: ReturnType<typeof route>;
  try {
    routed = route(argv, COMMANDS);
  } catch (error) {
    return report(early, toCliError(error));
  }
  const { spec, values } = routed;
  const out = new Output({
    stdout: deps.stdout,
    stderr: deps.stderr,
    env: deps.env,
    json: bool(values, 'json'),
    quiet: bool(values, 'quiet'),
    verbose: bool(values, 'verbose') || deps.env.WEIR_DEBUG === '1',
    noColor: bool(values, 'no-color'),
  });

  if (bool(values, 'version')) {
    const v = versions();
    out.line(`weir ${v.cli} (sdk ${v.sdk}, node ${process.versions.node})`);
    return EXIT.ok;
  }
  if (!spec) {
    if (
      routed.group &&
      !bool(values, 'help') &&
      COMMANDS.every((c) => c.path[0] !== routed.group)
    ) {
      return report(
        out,
        new CliError(EXIT.usage, `Unknown command "${routed.group}". Run weir --help.`),
      );
    }
    out.line(overviewHelp(COMMANDS, routed.group));
    return argv.length === 0 || bool(values, 'help') ? EXIT.ok : EXIT.usage;
  }
  if (bool(values, 'help')) {
    out.line(commandHelp(spec));
    return EXIT.ok;
  }

  const noInput = bool(values, 'no-input');
  const ci = deps.env.CI !== undefined && deps.env.CI !== '' && deps.env.CI !== 'false';
  const ctx = new Context({
    out,
    env: deps.env,
    cwd: deps.cwd,
    terminal: {
      stdin: deps.stdin,
      stderr: deps.stderr,
      interactive: deps.stdin.isTTY === true && deps.stderr.isTTY === true && !ci && !noInput,
    },
    flags: {
      json: out.json,
      profile: str(values, 'profile'),
      noColor: bool(values, 'no-color'),
      noInput,
      yes: bool(values, 'yes'),
      quiet: out.quiet,
      verbose: out.verbose,
    },
    signal: deps.signal ?? new AbortController().signal,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.keychain ? { keychain: deps.keychain } : {}),
  });

  try {
    const code = (await spec.run(ctx, routed)) ?? EXIT.ok;
    return deps.signal?.aborted ? EXIT.interrupted : code;
  } catch (error) {
    if (deps.signal?.aborted) return EXIT.interrupted;
    let host: string | undefined;
    try {
      host = (await ctx.session()).host;
    } catch {
      host = undefined;
    }
    return report(out, toCliError(error, host ? { host } : {}));
  }
}

function report(out: Output, error: CliError): number {
  if (error.exitCode === EXIT.interrupted) return error.exitCode;
  const [first, ...rest] = error.message.split('\n');
  out.error(`${out.paintErr('red', 'Error:')} ${first}`);
  for (const line of rest) out.error(line);
  for (const detail of error.details) out.error(`  ${detail}`);
  if (error.traceId) out.error(out.dimErr(`  Trace ID ${error.traceId}`));
  return error.exitCode;
}
