// @weir/ledger: the hash-chained, append-only audit ledger (SPEC FR-90..92, §6.5, §6.6).
// append() is the only way to write it (CLAUDE.md golden rule 3); redact() the only way to change
// a stored payload; verify() recomputes a chain.

export { append, type LedgerInput, type ParsedLedgerInput, parseLedgerInput } from './append';
export {
  type EntryHashFields,
  entryHash,
  entryHashInput,
  GENESIS_HASH,
  payloadHash,
  sha256Hex,
} from './hash';
export { type InspectedEntry, inspectEntry } from './inspect';
export { CanonicalizeError, canonicalize, type JsonObject, type JsonValue } from './jcs';
export { type RedactInput, redact } from './redact';
export {
  type ChainEntry,
  ChainVerifier,
  checkEntry,
  type ExpectedLink,
  verifyEntry,
} from './verifier';
export {
  VERIFY_BATCH_SIZE,
  type VerifyOptions,
  type VerifyProgress,
  type VerifyResult,
  verify,
} from './verify';
