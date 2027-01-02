// The document reader (ADR 0011) with real processes: documents come out as they do in this
// process, and one that goes over a limit ends with a fixed code and leaves nothing running.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectUploadType } from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExtractionError } from './extract';
import { createDocumentReader, type DocumentInput, type ReaderLimits, readDocument } from './read';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'nqg');
/** Far above what the processes need, so that a busy machine does not fail a test. */
const TEST_TIMEOUT = 180_000;

const reader = (limits?: Partial<ReaderLimits>) =>
  createDocumentReader({
    entry: new URL('./test/reader-process.ts', import.meta.url),
    execArgv: ['--import', 'tsx'],
    ...(limits ? { limits } : {}),
  });
const text = (content: string): DocumentInput => ({
  title: 'Note',
  mediaType: 'text/plain',
  content: new TextEncoder().encode(content),
});
const signal = () => new AbortController().signal;
const errorOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error('Expected the read to fail.');
    },
    (error: unknown) => error,
  );
const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('createDocumentReader', { timeout: TEST_TIMEOUT }, () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'weir-read-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** The process ID that a `loop` document wrote, once it has. */
  const pidIn = async (file: string): Promise<number> => {
    for (;;) {
      try {
        const pid = Number(readFileSync(file, 'utf8'));
        if (pid > 0) return pid;
      } catch {
        // Not written yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  it('reads every format as this process does', async () => {
    const read = reader();
    for (const fileName of readdirSync(FIXTURES)) {
      const content = new Uint8Array(readFileSync(join(FIXTURES, fileName)));
      const detected = detectUploadType(fileName, content);
      if (!detected.ok) throw new Error(`fixture ${fileName}: ${detected.reason}`);
      const document = { title: fileName, mediaType: detected.mediaType, content };
      expect(await read(document, signal()), fileName).toEqual(await readDocument(document));
    }
  });

  it('ends a document at the time limit while other work goes on, then reads the next', async () => {
    const read = reader({ timeMs: 20_000 });
    const file = join(dir, 'limit');
    let settled = false;
    const slow = errorOf(read(text(`loop|${file}`), signal())).finally(() => {
      settled = true;
    });
    const next = read(text('Quiet hours are 22:00 to 08:00.'), signal());
    const pid = await pidIn(file);
    // The document is being read, and this process still runs timers.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);

    const error = await slow;
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error).toMatchObject({ code: 'too_complex' });
    expect(isRunning(pid)).toBe(false);
    expect((await next).chunks.map((c) => c.text)).toEqual(['Quiet hours are 22:00 to 08:00.']);
  });

  it('ends a document that fills its heap', async () => {
    expect(await errorOf(reader({ heapMb: 128 })(text('heap'), signal()))).toMatchObject({
      code: 'too_complex',
    });
  });

  it.runIf(process.platform === 'linux')('ends a document that fills other memory', async () => {
    expect(await errorOf(reader({ residentMb: 400 })(text('buffers'), signal()))).toMatchObject({
      code: 'too_complex',
    });
  });

  it('stops when the job is stopped', async () => {
    const read = reader();
    const job = new AbortController();
    const file = join(dir, 'stopped');
    const running = errorOf(read(text(`loop|${file}`), job.signal));
    const waiting = errorOf(read(text('Never read.'), job.signal));
    const pid = await pidIn(file);
    const reason = new Error('stopping');
    job.abort(reason);
    expect(await running).toBe(reason);
    expect(await waiting).toBe(reason);
    expect(isRunning(pid)).toBe(false);
  });

  it('passes on the code of a document it cannot read, and a crash as one that may be retried', async () => {
    const read = reader();
    expect(await errorOf(read(text(' \n '), signal()))).toMatchObject({ code: 'empty' });
    const crash = await errorOf(read(text('exit'), signal()));
    expect(crash).toBeInstanceOf(Error);
    expect(crash).not.toBeInstanceOf(ExtractionError);
  });
});
