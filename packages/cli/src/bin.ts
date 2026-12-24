// `weir`: runs main() with the process's streams, and exits 130 on Ctrl+C.

import { main } from './main';

const controller = new AbortController();
let interrupts = 0;
process.on('SIGINT', () => {
  interrupts++;
  controller.abort();
  // A second Ctrl+C, or a command that ignores the signal, still ends the process.
  if (interrupts > 1) process.exit(130);
  setTimeout(() => process.exit(130), 2_000).unref();
});

const code = await main(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  stdin: process.stdin,
  env: process.env,
  cwd: process.cwd(),
  signal: controller.signal,
});
process.exitCode = code;
