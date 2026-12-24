// Breached-password check (D-04) against the Have I Been Pwned range API. k-anonymity: only the
// first 5 hex characters of the password's SHA-1 leave the process. Fails open: if the service is
// unreachable or answers badly the password is accepted and a warning is logged, so an outage at
// a third party never blocks sign-up or password reset.

import { createHash } from 'node:crypto';

const RANGE_URL = 'https://api.pwnedpasswords.com/range/';
const DEFAULT_TIMEOUT_MS = 2_000;

interface BreachCheckLogger {
  warn: (fields: Record<string, unknown>, message: string) => void;
}

export interface BreachCheckOptions {
  /** `HIBP_ENABLED`; when false the check is skipped (air-gapped installs). Default true. */
  enabled?: boolean;
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  logger?: BreachCheckLogger;
  timeoutMs?: number;
}

/** Counts in a range response for one hash suffix; 0 when absent. Padding rows have count 0. */
export function breachCount(body: string, suffix: string): number {
  const wanted = suffix.toUpperCase();
  for (const line of body.split(/\r?\n/)) {
    const [hashSuffix, count] = line.trim().split(':');
    if (hashSuffix?.toUpperCase() === wanted) {
      const parsed = Number(count);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    }
  }
  return 0;
}

/** True when the password appears in a known breach. Never throws. */
export async function isPasswordBreached(
  password: string,
  options: BreachCheckOptions = {},
): Promise<boolean> {
  if (options.enabled === false) return false;
  const sha1 = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);
  const doFetch = options.fetch ?? fetch;
  try {
    const response = await doFetch(`${RANGE_URL}${prefix}`, {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'Weir password check' },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok) {
      options.logger?.warn(
        { status: response.status },
        'breached-password check unavailable; password accepted',
      );
      return false;
    }
    return breachCount(await response.text(), suffix) > 0;
  } catch (error) {
    options.logger?.warn(
      { reason: error instanceof Error ? error.name : 'unknown' },
      'breached-password check failed; password accepted',
    );
    return false;
  }
}
