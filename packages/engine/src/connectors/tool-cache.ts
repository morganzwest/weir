// Result cache for read-only connector tools (D-226): an in-memory, size-capped LRU in the engine
// process. Keys are the workspace, the tool's contract, the "Everyone" redaction rules and the
// canonical JSON of the arguments after locks; values are results already redacted for everyone,
// so a raw value never sits in memory longer than one call. Nothing is written to the database.
// Time comes from the caller's injected clock (CONVENTIONS §7).

import { canonicalize } from '@weir/ledger';

interface CachedToolResult {
  output: Record<string, unknown>;
  /** Redactions the "Everyone" rules made when the result was stored. */
  redactions: number;
}

export interface ToolResultCache {
  /** The entry for `key` if it has not expired at `nowMs`; a hit moves it to the newest place. */
  get(key: string, nowMs: number): CachedToolResult | undefined;
  /** Stores `value` for `ttlMs`; evicts the oldest entries beyond the caps. */
  set(key: string, value: CachedToolResult, ttlMs: number, nowMs: number): void;
  readonly size: number;
}

const TOOL_CACHE_LIMITS = {
  maxEntries: 1000,
  /** Sum of the entries' JSON sizes. */
  maxBytes: 32 * 1024 * 1024,
} as const;

interface Entry {
  value: CachedToolResult;
  expiresAt: number;
  bytes: number;
}

export function createToolResultCache(
  limits: { maxEntries?: number; maxBytes?: number } = {},
): ToolResultCache {
  const maxEntries = limits.maxEntries ?? TOOL_CACHE_LIMITS.maxEntries;
  const maxBytes = limits.maxBytes ?? TOOL_CACHE_LIMITS.maxBytes;
  const entries = new Map<string, Entry>();
  let bytes = 0;

  const remove = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    bytes -= entry.bytes;
  };

  return {
    get(key, nowMs) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= nowMs) {
        remove(key);
        return undefined;
      }
      // Map order is insertion order: re-inserting makes this the most recently used.
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, ttlMs, nowMs) {
      remove(key);
      const size = Buffer.byteLength(JSON.stringify(value.output), 'utf8') + key.length;
      if (ttlMs <= 0 || size > maxBytes) return;
      entries.set(key, { value, expiresAt: nowMs + ttlMs, bytes: size });
      bytes += size;
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries && bytes <= maxBytes) break;
        remove(oldest);
      }
    },
    get size() {
      return entries.size;
    },
  };
}

/**
 * The cache key of a call, or null when the arguments are not plain JSON (such a call is not
 * cached). `rulesHash` ties an entry to the redaction it was stored under, so a policy change
 * never serves a result redacted by the old rules.
 */
export function toolCacheKey(parts: {
  workspaceId: string;
  contractId: string;
  rulesHash: string | null;
  args: Record<string, unknown>;
}): string | null {
  try {
    return [
      parts.workspaceId,
      parts.contractId,
      parts.rulesHash ?? '-',
      canonicalize(parts.args),
    ].join('\u0000');
  } catch {
    return null;
  }
}
