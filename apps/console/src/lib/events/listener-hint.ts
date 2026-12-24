// The send dialog's live hint under Event name (prototype main-pages.md §2): what listens to the
// typed name. Pure, so the copy is unit-tested.

import type { EventListener } from '@weir/core';

export const NO_LISTENER_HINT = 'No contract or flow listens to this event yet.';

/**
 * "Contract v{version}, {risk} risk. Triggers {flows | no flows}." for an active contract,
 * "Triggers {flows}." for a flow trigger that is not a contract, else the none copy.
 */
export function listenerHint(name: string, listeners: readonly EventListener[]): string {
  const trimmed = name.trim();
  const found = listeners.find((listener) => listener.name === trimmed);
  if (!found) return NO_LISTENER_HINT;
  const flows = found.flows.join(', ');
  if (found.contract) {
    const { version, risk } = found.contract;
    return `Contract v${version}, ${risk} risk. Triggers ${flows || 'no flows'}.`;
  }
  return flows ? `Triggers ${flows}.` : NO_LISTENER_HINT;
}
