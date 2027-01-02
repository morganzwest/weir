// Reading one document (SPEC FR-51, NFR-05, ADR 0011): extract, clean and chunk. Parsing is
// synchronous work that nothing can interrupt from inside its own thread, so the engine reads every
// document in a process of its own (`createDocumentReader`), which it ends at a time or memory limit.
// Runs and everything else in the engine go on meanwhile.

import { type ChildProcess, fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  KNOWLEDGE_LIMITS,
  type KnowledgeDocumentError,
  type KnowledgeMediaType,
} from '@weir/schemas';
import { chunkText, type TextChunk } from './chunk';
import { ExtractionError, extractDocumentText } from './extract';

export interface DocumentInput {
  title: string;
  mediaType: KnowledgeMediaType;
  content: Uint8Array;
}

export interface DocumentChunks {
  /** Characters of the cleaned text. */
  textChars: number;
  chunks: TextChunk[];
}

/** Throws ExtractionError when retrying cannot help, and any other error when it may. */
export type DocumentReader = (
  document: DocumentInput,
  signal: AbortSignal,
) => Promise<DocumentChunks>;

/** Reads a document in this process, with no limit on time or memory. The engine never calls it. */
export async function readDocument(document: DocumentInput): Promise<DocumentChunks> {
  const text = await extractDocumentText(document.content, document.mediaType);
  const chunks = chunkText(text, { title: document.title });
  if (chunks.length === 0) throw new ExtractionError('empty');
  if (chunks.length > KNOWLEDGE_LIMITS.maxChunksPerDocument) throw new ExtractionError('too_long');
  return { textChars: text.length, chunks };
}

type ReaderReply =
  | ({ kind: 'read' } & DocumentChunks)
  | { kind: 'failed'; code: KnowledgeDocumentError }
  | { kind: 'crashed'; name: string };

/** The reader process: reads the one document it is sent, answers, and is then ended. */
export function serveDocumentRead(): void {
  // Runs come first when the processor is busy.
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  process.once('message', async (document: DocumentInput) => {
    let reply: ReaderReply;
    try {
      reply = { kind: 'read', ...(await readDocument(document)) };
    } catch (error) {
      // The message of a parser error may quote the document, so only its name leaves (rule 8).
      reply =
        error instanceof ExtractionError
          ? { kind: 'failed', code: error.code }
          : { kind: 'crashed', name: error instanceof Error ? error.name : 'Error' };
    }
    process.send?.(reply);
  });
}

export interface ReaderLimits {
  /** From the start of the process to its answer. */
  timeMs: number;
  /** JavaScript heap of the process. */
  heapMb: number;
  /** All memory of the process, buffers included. Checked on Linux, where the engine ships. */
  residentMb: number;
}

/**
 * The largest documents of KNOWLEDGE_LIMITS take a second or two on a desktop, so two minutes
 * leave room for a slow, busy server. The memory limits fit beside the engine in the 1 GB its
 * container has.
 */
const READER_LIMITS: ReaderLimits = { timeMs: 120_000, heapMb: 448, residentMb: 640 };
const MEMORY_CHECK_MS = 250;

/** How a process ends when its heap is full, or when the system ends it to free memory. */
const OUT_OF_MEMORY_SIGNALS: readonly (string | null)[] = [
  'SIGABRT',
  'SIGTRAP',
  'SIGILL',
  'SIGKILL',
];
const ABORT_EXIT_CODE = 134;

/** Resident memory of a process, or 0 where the system does not show it. */
function residentMb(pid: number | undefined): number {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) / 1024;
  } catch {
    return 0;
  }
}

export interface DocumentReaderOptions {
  /** The module the process runs; it calls `serveDocumentRead()`. */
  entry: URL;
  /** Node options of the process. Default: those of this one. */
  execArgv?: readonly string[];
  limits?: Partial<ReaderLimits>;
}

function readInProcess(
  document: DocumentInput,
  signal: AbortSignal,
  options: DocumentReaderOptions,
): Promise<DocumentChunks> {
  const limits = { ...READER_LIMITS, ...options.limits };
  return new Promise((resolve, reject) => {
    const child: ChildProcess = fork(fileURLToPath(options.entry), [], {
      execArgv: [
        ...(options.execArgv ?? process.execArgv),
        `--max-old-space-size=${limits.heapMb}`,
      ],
      // It needs none of the engine's settings, and parsers may print parts of a document.
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    });
    let settle: (() => void) | null = null;
    // The first outcome counts. It is reported once the process is gone, so nothing stays behind.
    const end = (outcome: () => void) => {
      settle ??= outcome;
      child.kill('SIGKILL');
    };
    const overLimit = () => reject(new ExtractionError('too_complex'));
    const onAbort = () => end(() => reject(signal.reason));
    const onExit = () => child.kill('SIGKILL');
    const timer = setTimeout(() => end(overLimit), limits.timeMs);
    const memory = setInterval(() => {
      if (residentMb(child.pid) > limits.residentMb) end(overLimit);
    }, MEMORY_CHECK_MS);
    const cleanUp = () => {
      clearTimeout(timer);
      clearInterval(memory);
      signal.removeEventListener('abort', onAbort);
      process.removeListener('exit', onExit);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    process.once('exit', onExit);

    child.once('message', (message) => {
      const reply = message as ReaderReply;
      end(() => {
        if (reply.kind === 'read') resolve({ textChars: reply.textChars, chunks: reply.chunks });
        else if (reply.kind === 'failed') reject(new ExtractionError(reply.code));
        else reject(new Error(`The document reader failed: ${reply.name}.`));
      });
    });
    child.once('exit', (code, exitSignal) => {
      cleanUp();
      if (settle) settle();
      else if (OUT_OF_MEMORY_SIGNALS.includes(exitSignal) || code === ABORT_EXIT_CODE) overLimit();
      else reject(new Error(`The document reader ended early: ${exitSignal ?? code}.`));
    });
    child.on('error', (error) => {
      // A process that never started has no exit; for any other error the exit follows.
      if (child.pid !== undefined) return;
      cleanUp();
      reject(error);
    });
    // A process that ended before it took the document is reported by its exit.
    child.send(document, () => undefined);
  });
}

/**
 * Reads documents one at a time, each in a new process: a second one waits, because two of them at
 * the memory limit do not fit in the engine's container.
 */
export function createDocumentReader(options: DocumentReaderOptions): DocumentReader {
  let previous: Promise<unknown> = Promise.resolve();
  return (document, signal) => {
    const result = previous.then(() => {
      signal.throwIfAborted();
      return readInProcess(document, signal, options);
    });
    previous = result.catch(() => undefined);
    return result;
  };
}
