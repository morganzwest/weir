// Sample responses of HTTP and record steps (ADR 0009): what a simulated test run returns from a
// step that was not sent. The inspector offers the last response a system really gave in a test run.

import { SAMPLE_RESPONSE_MAX } from '@weir/schemas';

/** Fields the record step adds to what the system returned. */
const RECORD_FLAGS: ReadonlySet<string> = new Set(['found', 'created', 'updated', 'deleted']);

/**
 * The output of a step that really ran, as the text of a sample response; null when there is
 * nothing to offer or it is too long to keep with the flow.
 */
export function sampleResponseText(type: string, output: unknown): string | null {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return null;
  let value: unknown;
  if (type === 'http') value = (output as { body?: unknown }).body;
  else if (type === 'record') {
    const fields = Object.entries(output).filter(([key]) => !RECORD_FLAGS.has(key));
    value = fields.length > 0 ? Object.fromEntries(fields) : undefined;
  }
  if (value === undefined || value === null || value === '') return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text.length <= SAMPLE_RESPONSE_MAX ? text : null;
}
