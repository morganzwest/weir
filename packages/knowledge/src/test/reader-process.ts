// The reader process of read.test.ts: a document whose text is one of the commands below never
// finishes, fills the memory or ends the process. Every other document is read as in the engine.

import { writeFileSync } from 'node:fs';
import type { DocumentInput } from '../read';
import { serveDocumentRead } from '../read';

const MIB = 1024 * 1024;

const commands: Record<string, (argument: string) => void> = {
  /** Writes its process ID to the file named, then never returns. */
  loop: (file) => {
    writeFileSync(file, String(process.pid));
    for (;;);
  },
  heap: () => {
    const kept: number[][] = [];
    for (;;) kept.push(new Array(10_000).fill(kept.length));
  },
  /** Memory outside the JavaScript heap, slowly. Answers if nothing ended it at 1 GB. */
  buffers: () => {
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const kept: Buffer[] = [];
    while (kept.length < 32) {
      kept.push(Buffer.alloc(32 * MIB, 1));
      // Blocks, so that the document is not read and answered meanwhile.
      Atomics.wait(pause, 0, 0, 100);
    }
    process.send?.({ kind: 'failed', code: 'unreadable' });
  },
  exit: () => process.exit(1),
};

process.once('message', (document: DocumentInput) => {
  const [command = '', argument = ''] = new TextDecoder().decode(document.content).split('|');
  commands[command]?.(argument);
});
serveDocumentRead();
