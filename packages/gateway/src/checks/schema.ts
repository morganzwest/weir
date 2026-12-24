// FR-22 #2 Schema (D-115): when a contract with the event's name is active, the payload must be
// valid against the pinned or live version's JSON Schema (draft 2020-12, additionalProperties
// false). Deprecated contracts are not validated; the Permission check refuses them.

import { validateContractData } from '../contracts/validator';
import type { CheckContext, CheckOutcome } from '../types';

/** Messages shown in the check detail; the rest are counted. */
const MAX_LISTED = 5;

const fail = (d: string, first: string): CheckOutcome => ({
  ok: false,
  d,
  reason: `Schema validation failed: ${first}`,
});

export function checkSchema({ event, contract }: CheckContext): CheckOutcome {
  if (!contract) {
    return {
      ok: true,
      d:
        event.source.kind === 'flow'
          ? 'Internal event from a published flow'
          : 'Typed event, no contract attached',
    };
  }
  if (contract.status === 'deprecated') {
    return { ok: true, d: 'Not checked: the contract is deprecated' };
  }
  const { version } = contract;
  if (!version) {
    const missing = `${contract.name} has no version ${contract.requestedVersion}`;
    return fail(missing, missing);
  }
  const result = validateContractData(version.schemaHash, version.jsonSchema, event.data);
  if (result.ok) return { ok: true, d: `Valid against ${contract.name} v${version.version}` };
  const messages = result.issues.map((i) => i.message);
  const listed = messages.slice(0, MAX_LISTED).join('; ');
  const more = messages.length - MAX_LISTED;
  const d = more > 0 ? `${listed}, and ${more} more` : listed;
  return fail(d, messages[0] ?? 'The payload is not valid');
}
