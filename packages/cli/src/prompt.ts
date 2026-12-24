// Prompts on stderr, answers from stdin, only when both are terminals, CI is unset and --no-input
// was not given. A command that needs an answer otherwise fails with exit 2 and says which flag
// gives it.

import { createInterface } from 'node:readline/promises';
import { CliError, EXIT } from './errors';

export interface Terminal {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  interactive: boolean;
}

/** Asks a yes/no question that states the consequence. `--yes` answers it. */
export async function confirm(
  terminal: Terminal,
  question: string,
  options: { yes: boolean },
): Promise<boolean> {
  if (options.yes) return true;
  if (!terminal.interactive) {
    throw new CliError(EXIT.usage, `${question}\nThis needs confirmation. Pass --yes to confirm.`);
  }
  const answer = await ask(terminal, `${question}\nType y to confirm: `);
  return /^y(es)?$/i.test(answer.trim());
}

export async function ask(terminal: Terminal, question: string): Promise<string> {
  if (!terminal.interactive) {
    throw new CliError(
      EXIT.usage,
      'This needs an answer, but prompts are off (--no-input, CI or no terminal).',
    );
  }
  const rl = createInterface({ input: terminal.stdin, output: terminal.stderr, terminal: true });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** Reads a secret without echoing it. */
export async function askHidden(terminal: Terminal, question: string): Promise<string> {
  if (!terminal.interactive || !terminal.stdin.setRawMode) {
    throw new CliError(EXIT.usage, 'This needs a passphrase, but prompts are off.');
  }
  const { stdin, stderr } = terminal;
  stderr.write(question);
  stdin.setRawMode?.(true);
  stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = '';
    const onData = (chunk: Buffer | string) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          finish();
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          finish();
          reject(new CliError(EXIT.interrupted, 'Interrupted.'));
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    const finish = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      stderr.write('\n');
    };
    stdin.on('data', onData);
  });
}

/** All of stdin as text (for `--data-file -` and `login --with-key`). */
export async function readStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
