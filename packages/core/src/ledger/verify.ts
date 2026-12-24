// Verify integrity (SPEC FR-92, D-76, D-92): recomputes the workspace chain in batches with
// progress and records the result as `ledger.verified` by the reader. Every SPEC §2.1 role may
// verify (it reads the ledger; auditors are Viewers). One verification per workspace runs at a
// time in each process, so repeated clicks cannot pile full-chain scans onto the database.

import type { WorkspaceId } from '@weir/db';
import { type VerifyProgress, type VerifyResult, verify } from '@weir/ledger';
import { Conflict } from '@weir/schemas';
import { assertLedgerReader, type LedgerReader } from './list';

const running = new Set<string>();

export interface VerifyLedgerOptions {
  onProgress?: (progress: VerifyProgress) => void;
  /** Stops between batches (for example when the browser goes away); nothing is recorded then. */
  signal?: AbortSignal;
  /** Rows per batch (tests). */
  batchSize?: number;
}

/** Verifies the chain of `workspaceId` and records `ledger.verified` (FR-92). */
export async function verifyLedgerIntegrity(
  reader: LedgerReader,
  workspaceId: WorkspaceId,
  options: VerifyLedgerOptions = {},
): Promise<VerifyResult> {
  assertLedgerReader(reader, workspaceId);
  if (running.has(workspaceId)) {
    throw new Conflict(
      'A verification of this workspace is already running. Try again when it finishes.',
    );
  }
  running.add(workspaceId);
  try {
    return await verify(reader.tenant, workspaceId, {
      record: true,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.batchSize ? { batchSize: options.batchSize } : {}),
    });
  } finally {
    running.delete(workspaceId);
  }
}
