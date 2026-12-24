// Browser side of the ledger routes (T1.9): JSON fetches validated with the shared schemas, and
// the Verify integrity NDJSON stream read line by line.

import {
  type LedgerPage,
  type LedgerVerifyMessage,
  type LedgerView,
  ledgerEntryCheckSchema,
  ledgerEntrySchema,
  ledgerPageSchema,
  ledgerVerifyMessageSchema,
  ledgerViewToSearchParams,
  problemDetailsSchema,
} from '@weir/schemas';
import { z } from 'zod';

const entryDetailSchema = z.object({ entry: ledgerEntrySchema, check: ledgerEntryCheckSchema });
export type EntryDetail = z.infer<typeof entryDetailSchema>;

/** A refused or failed request, with the problem detail to show. */
export class LedgerRequestError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(detail);
  }
}

async function failure(response: Response): Promise<LedgerRequestError> {
  const body = problemDetailsSchema.safeParse(await response.json().catch(() => null));
  return new LedgerRequestError(
    response.status,
    body.success ? body.data.detail : 'Something went wrong. Try again in a moment.',
  );
}

async function getJson<T>(url: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await failure(response);
  return schema.parse(await response.json());
}

/** `/{org}/{ws}/ledger` */
export const ledgerBase = (orgSlug: string, workspaceId: string) =>
  `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceId)}/ledger`;

export function fetchLedgerPage(
  base: string,
  view: LedgerView,
  signal?: AbortSignal,
): Promise<LedgerPage> {
  const params = ledgerViewToSearchParams({ ...view, entry: null });
  const query = params.toString();
  return getJson(`${base}/entries${query ? `?${query}` : ''}`, ledgerPageSchema, signal);
}

export function fetchLedgerEntry(
  base: string,
  seq: number,
  signal?: AbortSignal,
): Promise<EntryDetail> {
  return getJson(`${base}/entries/${seq}`, entryDetailSchema, signal);
}

/** The Export view download URL for a view's search and type. */
function ledgerExportHref(base: string, view: Pick<LedgerView, 'q' | 'type'>): string {
  const params = ledgerViewToSearchParams({
    q: view.q,
    type: view.type,
    before: null,
    after: null,
    entry: null,
  }).toString();
  return `${base}/export${params ? `?${params}` : ''}`;
}

/** Starts Verify integrity and calls `onMessage` for every line until the stream ends. */
export async function streamVerification(
  base: string,
  onMessage: (message: LedgerVerifyMessage) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(`${base}/verify`, {
    method: 'POST',
    headers: { accept: 'application/x-ndjson' },
    cache: 'no-store',
    signal,
  });
  if (!response.ok || !response.body) throw await failure(response);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffered += value;
    const lines = buffered.split('\n');
    buffered = done ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      if (line.trim() === '') continue;
      const parsed = ledgerVerifyMessageSchema.safeParse(JSON.parse(line));
      if (parsed.success) onMessage(parsed.data);
    }
    if (done) return;
  }
}

/**
 * Export view: fetches the download so a refused request (an expired session, a problem response)
 * surfaces as an error instead of a saved problem document. `onStarted` runs once the server has
 * accepted (200); the file is saved when the stream completes. Throws LedgerRequestError.
 */
export async function downloadLedgerExport(
  base: string,
  view: Pick<LedgerView, 'q' | 'type'>,
  onStarted: () => void,
): Promise<void> {
  const response = await fetch(ledgerExportHref(base, view), {
    headers: { accept: 'application/x-ndjson, application/problem+json' },
    cache: 'no-store',
  });
  if (!response.ok) throw await failure(response);
  onStarted();
  let blob: Blob;
  try {
    blob = await response.blob();
  } catch {
    throw new LedgerRequestError(500, 'The export stopped part-way. Try again in a moment.');
  }
  const disposition = response.headers.get('content-disposition') ?? '';
  const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'ledger.jsonl';
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    // Give the browser a moment to start the save before the URL is released.
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}
